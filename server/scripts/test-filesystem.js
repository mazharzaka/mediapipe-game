import fs from 'fs';
import path from 'path';
import { matchZeroTokenFastPath } from '../ai/fastPath.js';
import { filesystem_mcp, ALLOWED_ROOTS } from '../ai/tools/filesystemTool.js';

let passed = 0;
let failed = 0;

function record(name, ok, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`[PASS] ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed += 1;
    console.error(`[FAIL] ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function runTests() {
  console.log('=== filesystem_mcp Automated Verification ===\n');

  // 1. Fast-Path tests
  const fastPathCases = [
    { phrase: 'إيه اللي في الداونلودز', expectedAction: 'list_directory', expectedPath: 'downloads' },
    { phrase: 'افتحلي ملفات الديسكتوب', expectedAction: 'list_directory', expectedPath: 'desktop' },
    { phrase: 'وريني مجلد Documents', expectedAction: 'list_directory', expectedPath: 'documents' },
    { phrase: 'دور على ملف PDF', expectedAction: 'search_files', expectedExt: 'pdf' },
    { phrase: 'هاتلي آخر ملفات نزلت', expectedAction: 'list_directory', expectedPath: 'downloads' },
  ];

  for (const tc of fastPathCases) {
    const match = matchZeroTokenFastPath(tc.phrase);
    const ok =
      match &&
      match.type === 'filesystem_mcp' &&
      match.tool === 'filesystem_mcp' &&
      match.args?.action === tc.expectedAction &&
      (!tc.expectedPath || match.args?.path === tc.expectedPath) &&
      (!tc.expectedExt || match.args?.extension === tc.expectedExt);
    record(
      `Fast-Path: "${tc.phrase}"`,
      Boolean(ok),
      ok ? `-> ${match.args.action} (${match.args.path || match.args.extension || match.args.query})` : `got ${JSON.stringify(match)}`
    );
  }

  // 1b. Non-interference with all 4 other boxes
  const nonInterferenceCases = [
    { phrase: 'ارفع الصوت', expectedNot: 'filesystem_mcp' },
    { phrase: 'الرامات عاملة كام', expectedNot: 'filesystem_mcp' },
    { phrase: 'افتح الحاسبة', expectedNot: 'filesystem_mcp' },
    { phrase: 'ابعتلي سكرين شوت', expectedNot: 'filesystem_mcp' },
  ];
  for (const nc of nonInterferenceCases) {
    const match = matchZeroTokenFastPath(nc.phrase);
    const ok = match && match.type !== nc.expectedNot;
    record(
      `Non-Interference: "${nc.phrase}"`,
      Boolean(ok),
      ok ? `-> ${match.type}` : `unexpectedly matched ${JSON.stringify(match)}`
    );
  }

  // 2. Direct tool tests inside a temporary folder under Documents (cleaned up in finally)
  const tempFolderName = `_zaza_fs_test_${Date.now()}`;
  const tempRoot = path.join(ALLOWED_ROOTS.documents, tempFolderName);

  try {
    // 2a. create_or_organize_file: mkdir
    const mkdirRes = await filesystem_mcp.execute({
      action: 'create_or_organize_file',
      operation: 'mkdir',
      targetPath: path.join(tempRoot, 'sub'),
    });
    record(
      'Tool: create_or_organize_file (mkdir)',
      Boolean(mkdirRes?.success && fs.existsSync(path.join(tempRoot, 'sub'))),
      mkdirRes?.message
    );

    // Seed sample files in temp folder
    const noteFile = path.join(tempRoot, 'notes.txt');
    const pdfFile = path.join(tempRoot, 'sub', 'sample_report.pdf');
    const largeFile = path.join(tempRoot, 'large.txt');
    const exeFile = path.join(tempRoot, 'fake.exe');
    fs.writeFileSync(noteFile, 'مرحباً ظاظا — اختبار قراءة الملف النصي', 'utf8');
    fs.writeFileSync(pdfFile, '%PDF-1.4 mock', 'utf8');
    fs.writeFileSync(largeFile, 'A'.repeat(25 * 1024), 'utf8');
    fs.writeFileSync(exeFile, 'MZ', 'utf8');

    // 2b. list_directory
    const listRes = await filesystem_mcp.execute({
      action: 'list_directory',
      path: tempRoot,
      limit: 50,
    });
    const listOk =
      listRes?.success === true &&
      Array.isArray(listRes.items) &&
      listRes.items.some((i) => i.name === 'notes.txt' && i.type === 'file') &&
      listRes.items.some((i) => i.name === 'sub' && i.type === 'directory');
    record(
      'Tool: list_directory',
      Boolean(listOk),
      listOk ? `returned ${listRes.returnedCount} items` : JSON.stringify(listRes)
    );

    // 2c. search_files (by extension + maxDepth)
    const searchRes = await filesystem_mcp.execute({
      action: 'search_files',
      extension: 'pdf',
      path: tempRoot,
      maxDepth: 3,
    });
    const searchOk =
      searchRes?.success === true &&
      Array.isArray(searchRes.results) &&
      searchRes.results.some((r) => r.name === 'sample_report.pdf');
    record(
      'Tool: search_files (extension: pdf)',
      Boolean(searchOk),
      searchOk ? `found ${searchRes.count} match(es)` : JSON.stringify(searchRes)
    );

    // 2d. read_text_file (valid .txt)
    const readRes = await filesystem_mcp.execute({
      action: 'read_text_file',
      path: noteFile,
    });
    const readOk =
      readRes?.success === true &&
      typeof readRes.content === 'string' &&
      readRes.content.includes('اختبار قراءة الملف النصي');
    record(
      'Tool: read_text_file (valid .txt)',
      Boolean(readOk),
      readOk ? `${readRes.sizeBytes} bytes` : JSON.stringify(readRes)
    );

    // 2e. create_or_organize_file: copy + overwrite guard + move
    const copiedFile = path.join(tempRoot, 'notes_copy.txt');
    const copyRes = await filesystem_mcp.execute({
      action: 'create_or_organize_file',
      operation: 'copy',
      sourcePath: noteFile,
      targetPath: copiedFile,
    });
    record(
      'Tool: create_or_organize_file (copy)',
      Boolean(copyRes?.success && fs.existsSync(copiedFile)),
      copyRes?.message
    );

    const overwriteBlocked = await filesystem_mcp.execute({
      action: 'create_or_organize_file',
      operation: 'copy',
      sourcePath: noteFile,
      targetPath: copiedFile,
      overwrite: false,
    });
    record(
      'Guard: create_or_organize_file blocks overwrite by default',
      overwriteBlocked?.success === false && overwriteBlocked?.error?.code === 'TARGET_ALREADY_EXISTS',
      overwriteBlocked?.error?.code
    );

    const movedFile = path.join(tempRoot, 'sub', 'notes_moved.txt');
    const moveRes = await filesystem_mcp.execute({
      action: 'create_or_organize_file',
      operation: 'move',
      sourcePath: copiedFile,
      targetPath: movedFile,
    });
    record(
      'Tool: create_or_organize_file (move)',
      Boolean(moveRes?.success && fs.existsSync(movedFile) && !fs.existsSync(copiedFile)),
      moveRes?.message
    );

    // 3. Security Guard Tests
    const secEnvTraversal = await filesystem_mcp.execute({
      action: 'read_text_file',
      path: '../.env',
    });
    record(
      'Security: blocks "../.env" traversal',
      secEnvTraversal?.success === false && Boolean(secEnvTraversal?.error?.code),
      secEnvTraversal?.error?.code
    );

    const secSystem32 = await filesystem_mcp.execute({
      action: 'list_directory',
      path: 'C:\\Windows\\System32',
    });
    record(
      'Security: blocks "C:\\Windows\\System32"',
      secSystem32?.success === false && Boolean(secSystem32?.error?.code),
      secSystem32?.error?.code
    );

    const secDb = await filesystem_mcp.execute({
      action: 'read_text_file',
      path: path.resolve('server/data/zaza.db'),
    });
    record(
      'Security: blocks "server/data/zaza.db"',
      secDb?.success === false && Boolean(secDb?.error?.code),
      secDb?.error?.code
    );

    const secBinary = await filesystem_mcp.execute({
      action: 'read_text_file',
      path: exeFile,
    });
    record(
      'Security: blocks binary/disallowed extension (.exe)',
      secBinary?.success === false && secBinary?.error?.code === 'DISALLOWED_EXTENSION',
      secBinary?.error?.code
    );

    const secTooLarge = await filesystem_mcp.execute({
      action: 'read_text_file',
      path: largeFile,
    });
    record(
      'Security: blocks text file > 20KB',
      secTooLarge?.success === false && secTooLarge?.error?.code === 'FILE_TOO_LARGE',
      secTooLarge?.error?.code
    );
  } finally {
    // Clean up temporary test folder
    if (fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }

  console.log(`\n=== SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed}) ===`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
