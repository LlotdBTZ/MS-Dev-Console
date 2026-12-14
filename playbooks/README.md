# Playbooks

This public copy ships only a few example playbooks, which show the file format
the Playbook Center and the assistant read. They are placeholders, not guidance:
replace them with your own.

- `<category>/<id>/playbook.md` is one playbook. The frontmatter (id, category,
  title, summary, kind, clouds, tags) drives the Library card; the `## Intent`
  and `## Steps` sections are what the assistant reads by default.
- `collections/<id>/collection.md` is a suite: an ordered list of member
  playbooks. With `owns-members: true` its members are listed inside the suite
  instead of under their categories.
- An optional `DOCTRINE.md` here is the deployment doctrine the assistant's
  system prompt refers to. Without one, the app uses a short built-in default.

On first run these files are copied, add-if-absent, into the playbooks folder
under the app's Documents folder, where your edits are kept.
