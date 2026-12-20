// Feature list shared by the content scripts and the popup. To add a feature: add an entry
// here, then call OmniClick.register(id, { enable, disable }) from a content script.
const OMNICLICK_FEATURES = [
  {
    id: 'gmail-tabs',
    name: 'Custom Gmail tabs',
    description: 'Pin labels and saved searches as colorful tabs. Rename, edit, and reorder them per mailbox.',
    site: 'mail.google.com',
    defaultEnabled: false,
  },
  {
    id: 'gmail-notes',
    name: 'Private Gmail notes',
    description: 'Private thread notes with autosave, colors and inbox previews. Optional Google Drive sync.',
    site: 'mail.google.com',
    defaultEnabled: false,
  },
  {
    id: 'gmail-audio',
    name: 'Gmail audio player',
    description: 'Play .mp3 and .wav attachments (including GSM phone recordings) in Gmail without downloading.',
    site: 'mail.google.com',
  },
  {
    id: 'attachment-cleaner',
    name: 'Attachment cleaner',
    description: 'Find emails with large attachments, save them to a folder, and remove them from Gmail while keeping the emails.',
    site: 'Gmail (opens a page)',
    defaultEnabled: false,
  },
  {
    id: 'tab-recorder',
    name: 'Tab recorder',
    description: 'Record the current tab as a YouTube-ready video, with cursor, clicks and typing shown.',
    site: 'Any tab',
  },
];

const OmniClickSettings = {
  enabled(feature, saved) {
    return saved[feature.id] ?? (feature.defaultEnabled !== false);
  },
  async load() {
    const { features = {} } = await chrome.storage.sync.get('features');
    return Object.fromEntries(OMNICLICK_FEATURES.map((f) => [f.id, this.enabled(f, features)]));
  },
  async set(id, enabled) {
    const { features = {} } = await chrome.storage.sync.get('features');
    features[id] = enabled;
    await chrome.storage.sync.set({ features });
  },
};
