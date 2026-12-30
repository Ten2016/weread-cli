import { mkdir, readFile, chmod, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DATA, writeJson } from './storage.js';

const ROOT = join(DATA, 'cache');
const INDEX = join(ROOT, 'index.json');
const VERSION = 1;
const key = (value) => Buffer.from(String(value)).toString('base64url');
const bookFile = (userId, bookId) => join(ROOT, key(userId), `${key(bookId)}.json`);

async function read(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error('本地缓存无法读取，原文件已保留。');
  }
}

export class Cache {
  pending = Promise.resolve();
  loaded = null;

  async list(userId) {
    const index = await read(INDEX, { lastUserId: '', books: {} });
    if (index.version !== VERSION) return [];
    const owner = userId || index.lastUserId;
    return Object.values(index.books[owner] || {}).map((book) => ({ ...book, cacheUserId: owner }));
  }

  async get(userId, bookId) {
    if (!userId) return null;
    const file = bookFile(userId, bookId);
    if (this.loaded?.file === file) return this.loaded.value;
    const value = await read(file, null);
    this.loaded = value?.version === VERSION ? { file, value } : null;
    return this.loaded?.value || null;
  }

  removeBook(userId, bookId) {
    const operation = this.pending
      .catch(() => {})
      .then(async () => {
        const catalog = await read(INDEX, null);
        const books = catalog?.books?.[userId];
        if (catalog?.version !== VERSION || !books || !Object.hasOwn(books, bookId)) {
          throw new Error('缓存列表已变化，请按 r 刷新。');
        }
        const file = bookFile(userId, bookId);
        await rm(file, { force: true });
        if (this.loaded?.file === file) this.loaded = null;
        delete books[bookId];
        try {
          await writeJson(INDEX, catalog);
        } catch {
          throw new Error('本书缓存文件已清除，列表更新失败，请重新执行清除操作。');
        }
      });
    this.pending = operation;
    return operation;
  }

  put(reading) {
    const { userId, book, chapters, cloud, index: chapterIndex, blocks } = reading;
    const uid = chapters[chapterIndex]?.uid;
    if (!userId || uid === undefined || !Array.isArray(blocks) || reading.message) return Promise.resolve();
    const operation = this.pending
      .catch(() => {})
      .then(async () => {
        const directory = join(ROOT, key(userId));
        for (const path of [DATA, ROOT]) {
          await mkdir(path, { recursive: true, mode: 0o700 });
          await chmod(path, 0o700);
        }
        const file = bookFile(userId, book.id);
        const old = await this.get(userId, book.id);
        const metadata = {
          id: book.id,
          title: book.title,
          author: book.author,
          url: book.url,
          format: book.format,
          inShelf: book.inShelf,
          readingProgress: book.readingProgress ?? cloud?.progress ?? null,
        };
        const value = {
          version: VERSION,
          book: metadata,
          chapters,
          cloud,
          content: { ...old?.content, [uid]: blocks.map((block) => ({ type: block.type, text: block.text })) },
        };
        await writeJson(file, value);
        this.loaded = { file, value };
        let catalog = await read(INDEX, null);
        if (catalog?.version !== VERSION) catalog = { version: VERSION, lastUserId: '', books: {} };
        catalog.lastUserId = userId;
        catalog.books[userId] = { ...catalog.books[userId], [book.id]: metadata };
        await writeJson(INDEX, catalog);
      });
    this.pending = operation;
    return operation;
  }
}
