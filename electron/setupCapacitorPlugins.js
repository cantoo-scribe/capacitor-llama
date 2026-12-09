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

/**
 * The contexts created by each renderer, released when it goes away: `webContents.id` -> key `<class>-<context id>`
 * -> ownership token `{ classKey, id }` (one object per recording). The renderer numbers its contexts from 0
 * (`LlamaContext`), restarting on a reload while the contexts live on in this process: without this, the first
 * `initContext` after a reload rejects with "Context already exists" and the previous models stay loaded. The
 * contexts of a webContents are released when its main frame starts a new document (reload, navigation), when its
 * renderer process is gone and when it is destroyed. Only for plugin classes with `initContext` and `releaseContext`.
 */
const contextOwners = new Map();

/** Records that `sender` owns the context; returns the token, or undefined if it was already recorded. */
function ownContext(classKey, sender, id) {
  if (sender.isDestroyed()) return undefined;

  let owned = contextOwners.get(sender.id);
  if (!owned) {
    owned = new Map();
    contextOwners.set(sender.id, owned);
    const senderId = sender.id;
    // Recent Electron (31 included) passes a details event first; older versions only have the positional arguments
    // (url, isInPlace, isMainFrame), now deprecated.
    sender.on('did-start-navigation', (details, _url, isInPlace, isMainFrame) => {
      const mainFrame = typeof details?.isMainFrame === 'boolean' ? details.isMainFrame : isMainFrame;
      const sameDocument = typeof details?.isSameDocument === 'boolean' ? details.isSameDocument : isInPlace;
      if (mainFrame === true && !sameDocument) releaseOwnedContexts(senderId);
    });
    sender.on('render-process-gone', () => releaseOwnedContexts(senderId));
    sender.once('destroyed', () => {
      releaseOwnedContexts(senderId);
      contextOwners.delete(senderId);
    });
  }

  const key = `${classKey}-${id}`;
  // A duplicate initContext rejects; it must not take over (then forget) the id of the earlier one.
  if (owned.has(key)) return undefined;
  const token = { classKey, id };
  owned.set(key, token);
  return token;
}

/** Forgets the context if `token` still is its ownership entry (a later release or init may have replaced it). */
function forgetOwnedContext(senderId, token) {
  const owned = contextOwners.get(senderId);
  const key = `${token.classKey}-${token.id}`;
  if (owned?.get(key) === token) owned.delete(key);
}

function releaseOwnedContexts(senderId) {
  const owned = contextOwners.get(senderId);
  if (!owned) return;
  const tokens = [...owned.values()];
  owned.clear();
  for (const { classKey, id } of tokens) {
    // Called synchronously: before its first await, the plugin unregisters a loaded context, and frees an
    // initializing id (aborting its load), so that the next initContext with this id passes.
    new Promise((resolve) => resolve(pluginInstanceRegistry[classKey].releaseContext({ id }))).catch((error) =>
      console.error(error),
    );
  }
}

/** `initContext`, `releaseContext` and `releaseAllContexts` keep `contextOwners` up to date. */
function invokeTrackingContexts(classKey, functionName, sender, args) {
  const pluginRef = pluginInstanceRegistry[classKey];
  const id = args[0]?.id;

  if (functionName === 'initContext' && typeof id === 'number') {
    // Recorded before the load, so that a reload during the load releases (aborts) it too. The aborted init of the
    // previous document then rejects: forgetOwnedContext keeps the new document's token for the same id (identity).
    const token = ownContext(classKey, sender, id);
    const result = new Promise((resolve) => resolve(pluginRef.initContext(...args)));
    if (token) result.catch(() => forgetOwnedContext(sender.id, token));
    return result;
  }
  if (functionName === 'releaseContext' && typeof id === 'number') {
    contextOwners.get(sender.id)?.delete(`${classKey}-${id}`);
  } else if (functionName === 'releaseAllContexts') {
    // Releases the contexts of every renderer, not only the caller's.
    for (const owned of contextOwners.values()) {
      for (const [key, token] of owned) {
        if (token.classKey === classKey) owned.delete(key);
      }
    }
  }
  return pluginRef[functionName](...args);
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
      const tracksContexts = functionList.includes('initContext') && functionList.includes('releaseContext');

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
          ipcMain.handle(`${classKey}-${functionName}`, (event, ...args) => {
            if (tracksContexts) return invokeTrackingContexts(classKey, functionName, event.sender, args);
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
