# Changes

## 0.15.0

- Upgrade into a separate directory. Back up existing data and read UPGRADE_V014.md before switching from 0.14.
- Scrolling up pauses live following immediately. Return to the bottom to resume.
- Display forwarded text and annotated quotes from both 0.14 and 0.15 as cards, preserving the original transcript.
- Check saved pin headers before deleting session files or a dedicated workspace. Clear pending browser drafts on removal.

## 0.15.0-rc.2

- Omit AGY and Codex account addresses from phone quota responses. Keep phone workspace collapse state in memory.
- Require confirmation for web verification. Stop when keyword extraction fails. Restrict the cloud helper's environment and validate supplied workspace paths.
- Remove verified local pin copies when removing a conversation. Reject stale pin writes. Archive or download pins first.
- Write new Markdown forwards under the Git-ignored attachments folder. Older workspace files and backups remain unchanged.
- Extend desktop masking and secret filtering. Require HTTPS for model API keys outside loopback.

## 0.15.0-rc.1

- Inspect AGY child tasks and step excerpts on desktop. Counts depend on available native history.
- Archive, restore, categorize and reorder pinned conversations. Save pinned messages as Markdown.
- Drag cards, forward selected text and move cards to another draft within a tab. Reloading clears the temporary shelf.
- Browse local skills and insert a skill name into the draft for review.
- Preview additional 0.14 metadata and opt in to a separate local chat and image import.
- Mask account and path patterns in child task labels and excerpts. Use neutral sample data, model labels and reaction defaults for distribution.
- Keep 0.14 installed for rollback. See [migration](UPGRADE_V014.md) and [security](SECURITY.md) before testing.

## 0.15.0-preview.4.1

- Keep the user’s message and images visible while folding each long text attachment independently. Copy the contents of a single attachment without the surrounding markers.
- Show a preview, character count and line count for pasted text that fits inline. Expand it in place to edit as plain text.

## 0.15.0-preview.4

- Added CLI installation and sign-in examples in both READMEs, plus rollback and security guidance.
- Added cooperative restart for idle local instances and Windows account console support for npm command shims.
- Restricted framing, scripts and document previews. Preserved the response status when an intermediary returns HTML.
- Improved account quota refresh, cold-start telemetry and handling of local model length limits.
- Added 0.15 smoke tests and CI configuration for Python 3.10 through 3.12.

## Moving from 0.14

Extract separately. Keep the old installation for features and data that have no automatic migration, including local chats, memory, existing schedules and the two-way Discord bot. See [compatibility](README.md) and [backup instructions](UPGRADE_V014.md).
