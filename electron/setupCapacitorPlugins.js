/**
 * This file is used to setup the Capacitor plugins for the Electron platform.
 * It converts the plugin methods to the ipcMain API events.
 * The events are called in the electron/preload.js file.
 *
 * It must be required from the Electron main process:
 *
 *   const { setupCapacitorElectronPlugins } = require('@cantoo/capacitor-llama/electron/setupCapacitorPlugins')
 *   app.whenReady().then(() => setupCapacitorElectronPlugins())
 *
 * The code of this file was written based on the capacitor-community/electron implementation.
 * https:// github.com/capacitor-community/electron/blob/main/src/electron-platform/util.ts#L89
 */

const { ipcMain } = require('electron');

const plugins = require('./electron-plugins');

function deepClone(object) {
  if (globalThis?.structuredClone) {
    return globalThis.structuredClone(object);
  }

  return JSON.parse(JSON.stringify(object));
}

const pluginInstanceRegistry = {};
const config = {};

function setupCapacitorElectronPlugins() {
  for (const pluginKey of Object.keys(plugins)) {
    for (const classKey of Object.keys(plugins[pluginKey]).filter((className) => className !== 'default')) {
      if (!pluginInstanceRegistry[classKey]) {
        pluginInstanceRegistry[classKey] = new plugins[pluginKey][classKey](deepClone(config));
      }

      const functionList = Object.getOwnPropertyNames(plugins[pluginKey][classKey].prototype).filter(
        (v) => v !== 'constructor',
      );

      for (const functionName of functionList) {
        if (functionName === 'addListener') {
          ipcMain.on(`event-add-${classKey}`, (event, type) => {
            const eventHandler = (...data) => event.sender.send(`event-${classKey}-${type}`, ...data);

            pluginInstanceRegistry[classKey].addListener(type, eventHandler);

            ipcMain.once(`event-remove-${classKey}-${type}`, () => {
              pluginInstanceRegistry[classKey].removeListener(type, eventHandler);
            });
          });
        } else if (functionName === 'removeAllListeners') {
          ipcMain.on(`event-remove-all-listeners`, () => {
            pluginInstanceRegistry[classKey].removeAllListeners();
          });
        } else {
          ipcMain.handle(`${classKey}-${functionName}`, (_event, ...args) => {
            const pluginRef = pluginInstanceRegistry[classKey];

            return pluginRef[functionName](...args);
          });
        }
      }
    }
  }
}

module.exports = {
  setupCapacitorElectronPlugins,
};
