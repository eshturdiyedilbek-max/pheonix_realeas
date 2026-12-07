// Tells the website it is running inside the Phoenix computer app (it then hides its download buttons).
// Nothing else from the computer is exposed to the page.
'use strict';
const { contextBridge } = require('electron');
contextBridge.exposeInMainWorld('phoenixDesktop', Object.freeze({ platform: process.platform }));
