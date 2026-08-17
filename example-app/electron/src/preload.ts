// The plugin ships its own preload, which exposes the electron implementation
// on window.CapacitorCustomPlatform. It replaces the generated ./rt/electron-rt.
require('@cantoo/capacitor-llama/electron/preload.js');
//////////////////////////////
// User Defined Preload scripts below
console.log('User Preload!');
