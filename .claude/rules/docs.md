---
paths:
  - "docs/**"
  - "CONTEXT.md"
  - "README.md"
---

# Docs

- **Vocabulary.** `CONTEXT.md` is the domain vocabulary. Write Dead letter, Replay, Operator and Order history. Framework terms such as Module, Controller and Provider do not go in it.
- **ADRs.** An ADR in `docs/adr/` is numbered `NNNN-kebab-title.md` and has `status:` frontmatter (`proposed`, then `accepted`). Its body has a one-paragraph decision, then the sections "Decisions and why", "Considered options" and "Consequences". To reverse a decision, write a new ADR that supersedes the old one, and leave the old ADR in place.
- **Design.** `docs/design/design.md` describes the system as built. Plans for future changes go in their own file, such as `docs/design/nestjs-migration.md`.
- **Stack lists.** The tooling lists in `README.md` and `CLAUDE.md` must match the code. When a dependency is added or removed, update both lists in the same PR.
