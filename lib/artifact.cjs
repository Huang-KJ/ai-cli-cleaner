const fs = require("node:fs");

// 限制單檔讀取量，並確認驗證期間路徑與描述元仍指向同一份檔案。
function readArtifact(file, limit, { exact = false, executable = false, invalid } = {}) {
  const initial = fs.lstatSync(file);
  if (!initial.isFile() || initial.size > limit || (exact && initial.size !== limit) ||
      (executable && !(initial.mode & 0o111))) {
    throw new Error(invalid ?? "Invalid native artifact format or size.");
  }
  const check = (current) => {
    if (current.dev !== initial.dev || current.ino !== initial.ino || current.mode !== initial.mode ||
        current.size !== initial.size || current.mtimeMs !== initial.mtimeMs || current.ctimeMs !== initial.ctimeMs) {
      throw new Error("Artifact changed during verification.");
    }
  };
  // 若檢查後路徑被換成 FIFO，非阻塞開啟可避免等待寫入端。
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    check(fs.fstatSync(fd));
    const bytes = Buffer.alloc(initial.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) throw new Error("Artifact ended before its recorded size.");
      offset += count;
    }
    check(fs.fstatSync(fd));
    check(fs.lstatSync(file));
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { readArtifact };
