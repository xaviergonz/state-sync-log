// typedoc needs the JavaScript API of TypeScript, which TypeScript 7 no longer has, so it gets a
// TypeScript 6 of its own instead of the one of the workspace. To be removed once it supports 7.
function readPackage(pkg) {
  if (pkg.name === "typedoc") {
    delete pkg.peerDependencies.typescript
    pkg.dependencies.typescript = "^6.0.3"
  }
  return pkg
}

module.exports = { hooks: { readPackage } }
