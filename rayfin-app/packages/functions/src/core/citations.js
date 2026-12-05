/**
 * A Foundry agent can leave the marker of a source that it read in its text, such as `【source:hsrc_23260fc5de477cca】` (a Skill file of the agent). A person
 * cannot open it, and the page it stands for is linked in the text already where it matters, so it is removed wherever a finding is recorded, shown or exported.
 * The file-search form of the marker (`【4:0†source】`) is removed too.
 */
const SOURCE_MARKER = /[ \t]*【(?:source:[^】\s]{1,80}|\d+:\d+†[^】\n]{0,80})】/g;

/** @param {unknown} text */
export const stripSourceMarkers = (text) => String(text ?? '').replace(SOURCE_MARKER, '');
