'use strict';

const projection = require('./projection');
const { Directory, createDirectory, EMPTY_DOCUMENT } = require('./directory');

module.exports = {
  Directory,
  createDirectory,
  EMPTY_DOCUMENT,
  ...projection,
};
