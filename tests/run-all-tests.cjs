const { execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

console.log('===============================================================');
console.log('CHẠY TOÀN BỘ TEST SUITE: SMART PARKING IOT (PROMPT 2C)');
console.log('===============================================================\n');

// Đảm bảo môi trường chạy test: nếu checkout mới chưa cài đặt web/node_modules
const webNodeModules = path.resolve('web/node_modules');
if (!fs.existsSync(webNodeModules)) {
  console.log('[SETUP] Phát hiện checkout mới chưa có web/node_modules, đang cài đặt dependencies...');
  execSync('npm --prefix web install', { stdio: 'inherit' });
}

let esbuildBin = path.resolve('web/node_modules/esbuild/bin/esbuild');
if (!fs.existsSync(esbuildBin)) {
  esbuildBin = path.resolve('node_modules/esbuild/bin/esbuild');
}
const esbuildCmd = fs.existsSync(esbuildBin) ? `node "${esbuildBin}"` : 'npx esbuild';

const tmpDir = path.join(os.tmpdir(), 'smart_parking_tests_' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });

const testFiles = [
  { name: 'Node-RED Core (Từ flows.json)', file: 'tests/nodered-parking-core.test.ts' },
  { name: 'V2 Main.pdf Features (K10-K24, W05/W10/W12/W14, F12, Web3D Dual-Barrier, Wokwi V2)', file: 'tests/v2-main-pdf-features.test.ts' },
  { name: 'Hardware Mock (Phân tách vào/ra, Hold Lockout, S1/S2, A->B->A, Turn ID)', file: 'tests/entry-exit-separation.test.ts' },
  { name: 'Hardware Sync & Heartbeat Expiry (15s Offline / 4.5s Slow, Heartbeat Isolation)', file: 'tests/hardware-sync.test.ts' },
  { name: 'Kinematics & Trajectory Engine (Ackermann, Reverse, Footprints)', file: 'web/src/kinematics.test.ts' }
];

let allPassed = true;

for (const test of testFiles) {
  console.log(`[TEST BẮT ĐẦU] ${test.name}...`);
  const outFile = path.join(tmpDir, path.basename(test.file, path.extname(test.file)) + '.cjs');
  try {
    execSync(`${esbuildCmd} "${test.file}" --bundle --platform=node --outfile="${outFile}"`, { stdio: 'pipe' });
    const output = execSync(`node "${outFile}"`, { encoding: 'utf8' });
    console.log(output.trim());
    console.log(`[PASS] ${test.name}\n`);
  } catch (err) {
    allPassed = false;
    console.error(`[FAIL] ${test.name}`);
    if (err.stdout) console.error(err.stdout.toString());
    if (err.stderr) console.error(err.stderr.toString());
    console.error(err.message);
  }
}

try {
  fs.rmSync(tmpDir, { recursive: true, force: true });
} catch (e) {}

if (!allPassed) {
  console.error('❌ MỘT SỐ TEST THẤT BẠI!');
  process.exit(1);
} else {
  console.log('🎉 TẤT CẢ TEST ĐÃ PASS 100%!');
}
