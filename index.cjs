'use strict';
// CJS 互操作入口：Node 22.12+ 支持 require() 同步加载 ESM；Node 26 完全支持。
// 旧调用方也可以直接 require('./src/index.js')（同样走 require(esm)）。
module.exports = require('./src/index.js');
