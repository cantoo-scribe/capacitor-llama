/**
 * This file is a bridge between the main process and the renderer process.
 * It's used to convert main process's methods to the Capacitor plugin API.
 * The events are declared in the electron/setupCapacitorPlugins.js file.
 *
 * It must be registered as the preload script of the BrowserWindow:
 *
 *   preload: require.resolve('@cantoo/capacitor-llama/electron/preload.js')
 */

const { contextBridge, ipcRenderer } = require('electron');

const plugins = require('./electron-plugins');

const contextApi = {};

Object.keys(plugins).forEach((pluginKey) => {
  Object.keys(plugins[pluginKey])
    .filter((className) => className !== 'default')
    .forEach((classKey) => {
      const functionList = Object.getOwnPropertyNames(plugins[pluginKey][classKey].prototype).filter(
        (v) => v !== 'constructor',
      );

      if (!contextApi[classKey]) {
        contextApi[classKey] = {};
      }

      functionList.forEach((functionName) => {
        if (!contextApi[classKey][functionName] && !['addListener', 'removeAllListeners'].includes(functionName)) {
          contextApi[classKey][functionName] = (...args) => ipcRenderer.invoke(`${classKey}-${functionName}`, ...args);
        }
      });

      // Events

      const listeners = {};
      const listenersOfTypeExist = (type) => type in listeners;

      Object.assign(contextApi[classKey], {
        addListener(type, callback) {
          // Deduplicate events
          if (!listenersOfTypeExist(type)) {
            listeners[type] = [];
            ipcRenderer.send(`event-add-${classKey}`, type);
            const eventHandler = (_, ...args) => {
              listeners[type].forEach((listener) => listener(...args));
            };
            ipcRenderer.addListener(`event-${classKey}-${type}`, eventHandler);
          }
          listeners[type].push(callback);

          return {
            remove: () => {
              const i = listeners[type].indexOf(callback);
              if (i >= 0) listeners[type].splice(i, 1);
            },
          };
        },
        removeAllListeners() {
          Object.entries(listeners).forEach(([, currListeners]) => {
            currListeners.splice(0, currListeners.length);
          });
        },
      });
    });
});

// This is where Capacitor looks the electron implementations up:
// https://github.com/ionic-team/capacitor/blob/871768049187afe9f5d358d3fe08b6f18f70533e/core/src/runtime.ts#L78
const customPlatform = { name: 'electron', plugins: contextApi };

// With contextIsolation the preload and the renderer don't share the same `window`,
// so the api has to go through the context bridge.
if (process.contextIsolated) {
  contextBridge.exposeInMainWorld('CapacitorCustomPlatform', customPlatform);
} else {
  window.CapacitorCustomPlatform = customPlatform;
}
