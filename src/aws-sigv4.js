// AWS Signature Version 4 for the aws_read tool's requests, so they need no
// AWS CLI or SDK: the profile's short-lived role credentials (src/aws-sso.js)
// sign each request here, in main, and never leave it.
//
// The algorithm is AWS's documented one (Signature Version 4 signing process):
// a canonical request, a string to sign over its hash, and a signing key
// derived from the secret key by HMAC-SHA256 over the date, region, service and
// "aws4_request". tests/unit/cloud-read.test.js checks it against AWS's own
// worked examples. Every header that is signed is lower-cased and trimmed; the
// query is sorted and encoded as AWS requires (RFC 3986, with "~" left alone).
'use strict';
const crypto = require('crypto');

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data, 'utf8').digest();
const sha256 = (data) => crypto.createHash('sha256').update(data, 'utf8').digest('hex');

// RFC 3986 percent-encoding as SigV4 wants it: everything but unreserved
// characters, and spaces as %20, never "+".
function uriEncode(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

// The canonical query string: each name and value encoded, sorted by name and
// then value.
function canonicalQuery(params) {
  return Object.entries(params || {})
    .map(([k, v]) => [uriEncode(k), uriEncode(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

// The canonical path: each segment encoded once (AWS services other than S3
// encode twice, but every path aws_read sends is already plain ASCII segments,
// for which once and twice are the same).
function canonicalPath(p) {
  const pathPart = String(p || '/');
  return pathPart.split('/').map((seg) => uriEncode(seg)).join('/') || '/';
}

// Signs one request. Returns the headers to send: the caller's, plus
// x-amz-date, x-amz-security-token (with a session token) and Authorization.
//   method, host, path, query (object), headers (object), body (string)
//   region, service, credentials { accessKeyId, secretAccessKey, sessionToken }
//   now: a Date (the request time)
function sign({ method, host, path = '/', query = {}, headers = {}, body = '', region, service, credentials, now = new Date() }) {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // 20150830T123600Z
  const dateStamp = amzDate.slice(0, 8);
  // S3 refuses a SigV4 request without x-amz-content-sha256, the body's hash,
  // signed like any other header. Other services accept it too, but only S3
  // needs it, so only S3 is sent it.
  if (service === 's3') headers = { ...headers, 'x-amz-content-sha256': sha256(body || '') };
  const all = { ...headers, host, 'x-amz-date': amzDate };
  if (credentials.sessionToken) all['x-amz-security-token'] = credentials.sessionToken;
  const lower = {};
  for (const [k, v] of Object.entries(all)) lower[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ');
  const names = Object.keys(lower).sort();
  const canonicalHeaders = names.map((n) => `${n}:${lower[n]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [
    method.toUpperCase(),
    canonicalPath(path),
    canonicalQuery(query),
    canonicalHeaders,
    signedHeaders,
    sha256(body || ''),
  ].join('\n');
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');
  const kDate = hmac('AWS4' + credentials.secretAccessKey, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');
  const out = { ...headers, 'x-amz-date': amzDate };
  if (credentials.sessionToken) out['x-amz-security-token'] = credentials.sessionToken;
  out.Authorization = `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { headers: out, signature, canonicalRequest, stringToSign };
}

module.exports = { sign, canonicalQuery, canonicalPath, uriEncode };
