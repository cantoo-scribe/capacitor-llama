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

/**
 * The main-side event handlers, one per (webContents, class, event type): `webContents.id` -> key `<class>-<type>` ->
 * promise of the `PluginListenerHandle` returned by the plugin. A renderer reload runs the preload again in the same
 * webContents and re-sends `event-add-<class>`, which reuses the existing handler; the handlers of a webContents are
 * removed from the plugin when it is destroyed.
 */
const bridgeListeners = new Map();

function addBridgeListener(classKey, sender, type) {
  if (sender.isDestroyed()) return;

  let senderListeners = bridgeListeners.get(sender.id);
  if (!senderListeners) {
    senderListeners = new Map();
    bridgeListeners.set(sender.id, senderListeners);
    sender.once('destroyed', () => removeBridgeListeners(sender.id));
  }

  const key = `${classKey}-${type}`;
  if (senderListeners.has(key)) return;

  const eventHandler = (...data) => {
    if (!sender.isDestroyed()) sender.send(`event-${classKey}-${type}`, ...data);
  };
  const handle = Promise.resolve()
    .then(() => pluginInstanceRegistry[classKey].addListener(type, eventHandler))
    .catch((error) => {
      // Lets a later event-add retry.
      if (senderListeners.get(key) === handle) senderListeners.delete(key);
      console.error(error);
    });
  senderListeners.set(key, handle);
}

function removeBridgeListeners(senderId) {
  const senderListeners = bridgeListeners.get(senderId);
  if (!senderListeners) return;
  bridgeListeners.delete(senderId);
  for (const handle of senderListeners.values()) {
    handle.then((listenerHandle) => listenerHandle?.remove()).catch((error) => console.error(error));
  }
}

/** `removeAllListeners` drops every handler of the class from the plugin: forget them, so that event-add adds again. */
function forgetBridgeListeners(classKey) {
  for (const senderListeners of bridgeListeners.values()) {
    for (const key of [...senderListeners.keys()]) {
      if (key.startsWith(`${classKey}-`)) senderListeners.delete(key);
    }
  }
}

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
            addBridgeListener(classKey, event.sender, type);
          });
        } else if (functionName === 'removeAllListeners') {
          ipcMain.on(`event-remove-all-listeners`, () => {
            forgetBridgeListeners(classKey);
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
