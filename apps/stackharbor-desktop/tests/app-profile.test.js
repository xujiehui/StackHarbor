'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');

const mainSource = readFileSync(require.resolve('../src/main.js'), 'utf8');
const appDataDirectory = path.resolve('profile-fixture', 'Application Support');

function loadProfile(profileDirectory) {
  const paths = { appData: appDataDirectory, userData: profileDirectory, sessionData: profileDirectory };
  const createdDirectories = [];
  const app = {
    getPath(name) { return paths[name]; },
    setPath(name, directory) { paths[name] = directory; },
    requestSingleInstanceLock() { return false; },
    quit() {},
    on() {},
  };
  runInNewContext(mainSource, {
    require(moduleName) {
      if (moduleName === 'path') return path;
      if (moduleName === 'electron') return { app };
      if (moduleName === 'fs') return { mkdirSync(directory) { createdDirectories.push(directory); } };
      if (moduleName === './dispatch-guard') return { createDispatchGuard() { return {}; } };
      return {};
    },
  });
  return { paths, createdDirectories };
}

test('product renames retain the original data and browser session directories', () => {
  const originalProfile = path.join(appDataDirectory, 'NightShift');
  for (const productName of ['StackHarbor', '归栈']) {
    const { paths, createdDirectories } = loadProfile(path.join(appDataDirectory, productName));
    assert.equal(paths.userData, originalProfile);
    assert.equal(paths.sessionData, originalProfile);
    assert.deepEqual(createdDirectories, [originalProfile]);
  }
});

test('existing and custom profiles are not redirected or modified', () => {
  for (const profileDirectory of [path.join(appDataDirectory, 'NightShift'), path.resolve('profile-fixture', 'custom-profile')]) {
    const { paths, createdDirectories } = loadProfile(profileDirectory);
    assert.equal(paths.userData, profileDirectory);
    assert.equal(paths.sessionData, profileDirectory);
    assert.deepEqual(createdDirectories, []);
  }
});
