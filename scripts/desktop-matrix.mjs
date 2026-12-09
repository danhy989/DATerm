// Keep the full platform configuration available without running it on every push.
const include = [
  { os: 'macos-15', artifact: 'macOS-arm64', bundles: 'app,dmg' },
  { os: 'windows-2022', artifact: 'Windows-x64', bundles: 'nsis' },
];
if (process.env.BUILD_ALL === 'true') include.push(
  { os: 'macos-15-intel', artifact: 'macOS-x64', bundles: 'app,dmg' },
  { os: 'ubuntu-22.04', artifact: 'Linux-x64', bundles: 'deb,appimage' },
);
console.log(JSON.stringify({ include }));
