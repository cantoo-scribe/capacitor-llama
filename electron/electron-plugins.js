/**
 * Registry of the Electron implementations shipped by this package.
 *
 * Both setupCapacitorPlugins.js (main process) and preload.js (renderer bridge)
 * iterate over this map, so the plugin classes only have to be declared once.
 */

const CapacitorLlama = require('./dist/plugin.js');

module.exports = {
  CapacitorLlama,
};
