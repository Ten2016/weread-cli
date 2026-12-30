import { BASE, initialState } from './session.js';
import { Cache } from './cache.js';
import { loadProgress } from './progress.js';

const SYNC_WARNING = '本地阅读不受影响，网页章节未能更新：';

function checkChapter(blocks, { wordCount, sections }) {
  const compact = (text) => text.replace(/[\s\u200b-\u200d\ufeff]/gu, '');
  const titles = sections?.map(compact).filter(Boolean) ?? [];
  const positions = new Map(titles.map((title) => [title, []]));
  let actual = 0;
  for (const block of blocks) {
    const text = block.text.replace(/\[图片(?:：[^\]\n]*)?\]/g, '');
    for (const line of text.split('\n')) {
      const value = compact(line);
      if (value) positions.get(value)?.push(actual);
      actual += [...value].length;
    }
  }

  // 同名小节必须分别匹配，正文中提到标题不能代替独立的小节标题。
  let previous = -1;
  let outOfOrder = false;
  const missing = [];
  for (const title of titles) {
    const position = positions.get(title).shift();
    if (position === undefined) missing.push(title);
    else {
      if (position < previous) outOfOrder = true;
      previous = position;
    }
  }

  const expected = Number(wordCount);
  const known = Number.isFinite(expected) && expected > 0;
  const counts = known ? `官方 ${expected} 字，提取 ${actual} 字` : `无官方字数，提取 ${actual} 字`;
  const issues = [];
  // 官方字数与去除图片占位、空白后的字符数口径有差异。
  if (known && Math.abs(actual - expected) > expected * 0.05) issues.push(actual < expected ? '字数偏少' : '字数偏多');
  if (!blocks.length) issues.push('正文为空');
  if (!known && blocks.at(-1)?.text.trimEnd().endsWith('...')) issues.push('疑似截断');
  if (outOfOrder) issues.push('小节顺序异常');
  if (missing.length) issues.push(`缺 ${missing.length} 节「${missing[0]}」${missing.length > 1 ? '等' : ''}`);
  if (issues.length) return { status: '正文可疑', suspect: true, detail: `${counts} · ${issues.join('，')}` };
  const sectionsKnown = titles.length === sections?.length;
  if (!known || !sectionsKnown) {
    return {
      status: '无法完整校验',
      detail: counts + (sectionsKnown ? '' : ' · 小节信息不足'),
    };
  }
  return { status: '校验通过', detail: counts + (titles.length ? ` · ${titles.length} 个小节顺序相符` : '') };
}

// 在网页上下文中执行。滚动和翻页会让选中项移到本章的小节。
function isChapterSelected({ start, end, count }) {
  const items = document.querySelectorAll('.readerCatalog_list_item');
  if (items.length !== count) return false;
  for (let i = start; i < end; i++) {
    if (items[i].classList.contains('readerCatalog_list_item_selected')) return true;
  }
  return false;
}

function normalize(book, inShelf = false, progress = null) {
  const readTime = Number(progress?.updateTime);
  const started = progress?.chapterUid > 0 || progress?.chapterOffset > 0 || progress?.progress > 0;
  const percent = progress ? (progress.progress ?? 0) : null;
  return {
    id: String(book.bookId),
    title: book.title || '未命名书籍',
    author: book.author || '',
    url: book.readerLink || '',
    format: book.format || '',
    inShelf,
    lastReadAt: started && Number.isFinite(readTime) && readTime > 0 ? readTime * 1000 : null,
    readingProgress: Number.isFinite(percent) && percent >= 0 && percent <= 100 ? percent : null,
  };
}

export class Books {
  constructor(session) {
    this.session = session;
    this.reader = null;
    this.home = null;
    this.current = null;
    this.web = null;
    this.cache = new Cache();
    this.syncTask = null;
    this.syncUid = null;
  }

  async shelf() {
    await this.session.start();
    const state = await this.session.shelfState();
    const shelf = state.shelf;
    const indexes = (shelf.rawIndexes || []).filter((index) => index.role === 'book' && index.type === 0);
    const books = new Map((shelf.rawBooks || []).map((book) => [String(book.bookId), book]));
    const progress = new Map((shelf.bookProgress || []).map((item) => [String(item.bookId), item]));
    const missing = indexes.map((index) => String(index.bookId)).filter((id) => !books.has(id) || !progress.has(id));
    for (let offset = 0; offset < missing.length; offset += 100) {
      const bookIds = missing.slice(offset, offset + 100);
      try {
        const data = await this.session.json('/web/shelf/syncBook', {
          method: 'POST',
          data: { bookIds, count: 100, isArchive: null, currentArchiveId: null, loadMore: true },
        });
        for (const book of data.books || []) books.set(String(book.bookId), book);
        for (const item of data.bookProgress || []) progress.set(String(item.bookId), item);
      } catch (error) {
        if (bookIds.some((id) => !books.has(id))) throw error;
      }
    }
    return indexes
      .map((index) => books.get(String(index.bookId)))
      .filter(Boolean)
      .map((book) => normalize(book, true, progress.get(String(book.bookId))));
  }

  async search(keyword, cursor = { sid: '', maxIdx: 0 }) {
    await this.session.start();
    const data = await this.session.json('/api/store/search', {
      params: { keyword, scope: 17, maxIdx: cursor.maxIdx, count: 20, sid: cursor.sid },
    });
    const entries = (data.results || []).filter((group) => group.scope === 17).flatMap((group) => group.books || []);
    const maxIdx = entries.at(-1)?.searchIdx ?? cursor.maxIdx;
    return {
      books: entries
        .filter((entry) => entry.bookInfo?.bookId)
        .map((entry) => normalize(entry.bookInfo, Boolean(entry.inshelf))),
      cursor: { sid: data.sid || cursor.sid, maxIdx },
      hasMore: Boolean(data.hasMore) && entries.length > 0 && maxIdx !== cursor.maxIdx,
    };
  }

  async recommendations() {
    await this.session.start(true);
    if (!this.home || this.home.isClosed()) this.home = await this.session.context.newPage();
    await this.home.goto(BASE, { waitUntil: 'domcontentloaded' });
    await this.home.waitForFunction(() =>
      Object.values(window.__NUXT__?.data || {}).some((value) => value?.type === 2 && Array.isArray(value.books)),
    );
    const data = await this.home.evaluate(
      () => Object.values(window.__NUXT__.data).find((value) => value?.type === 2 && Array.isArray(value.books)).books,
    );
    return data.filter((book) => book.bookId && book.type === 0).map((book) => normalize(book));
  }

  async add(book) {
    await this.session.start();
    if (book.inShelf) return;
    const result = await this.session.json('/web/shelf/add', { method: 'POST', data: { bookIds: [book.id] } });
    if (result.succ !== 1) throw new Error('加入书架未成功，请刷新书架确认后重试。');
    book.inShelf = true;
  }

  async closeReader() {
    await this.syncTask;
    await this.cache.pending.catch(() => {});
    const page = this.reader;
    this.reader = null;
    this.current = null;
    this.web = null;
    if (page && !page.isClosed()) await page.close();
  }

  async syncOnExit(uid) {
    await this.syncTask;
    await this.session.ready;
    if (!this.current || !this.session.authenticated || this.current.userId !== this.session.userId) return;
    await this.ensureWeb(this.current.book);
    await this.webChapter(uid, { readContent: false });
  }

  async cached() {
    return this.cache.list(this.session.userId);
  }

  async clearCache(book) {
    if (!book.cacheUserId || (this.session.userId && this.session.userId !== book.cacheUserId)) {
      throw new Error('缓存所属账号与当前账号不一致，请按 r 刷新。');
    }
    await this.cache.removeBook(book.cacheUserId, book.id);
  }

  async open(book) {
    await this.closeReader();
    const localBook = (await this.cached()).find((item) => item.id === book.id);
    const owner = book.cacheUserId || this.session.userId || localBook?.cacheUserId;
    const cached = await this.cache.get(owner, book.id);
    let metadata;
    if (cached) metadata = { ...cached, book: { ...book, ...cached.book }, userId: owner };
    else {
      await this.ensureWeb(book);
      metadata = { ...this.web, book, userId: this.session.userId };
    }
    const { chapters, cloud, userId } = metadata;
    metadata.book.readingProgress = book.readingProgress ?? metadata.book.readingProgress ?? cloud?.progress ?? null;
    book.readingProgress = metadata.book.readingProgress;
    let saved;
    let warning = '';
    try {
      saved = await loadProgress(userId, book.id);
    } catch (error) {
      warning = error.message;
    }
    let index = chapters.findIndex((chapter) => String(chapter.uid) === String(saved?.chapterUid));
    if (index < 0) index = chapters.findIndex((chapter) => String(chapter.uid) === String(cloud?.chapterUid));
    this.current = { book: metadata.book, chapters, cloud, userId, index: Math.max(0, index), warning };
    try {
      const reading = await this.chapter(this.current.index);
      reading.position = String(chapters[reading.index].uid) === String(saved?.chapterUid) ? saved.position : 0;
      return reading;
    } catch (error) {
      const available = cached ? chapters.findIndex((chapter) => cached.content?.[chapter.uid]?.length) : -1;
      if (available >= 0) {
        this.current.warning = `上次阅读的章节加载失败，已打开其他缓存章节。${error.message}`;
        return this.chapter(available);
      }
      return { ...this.current, blocks: [], fromCache: false, message: error.message };
    }
  }

  async ensureWeb(book) {
    await this.session.start(true);
    if (this.current && this.current.userId !== this.session.userId)
      throw new Error('当前登录账号与缓存所属账号不同，请切换账号后获取新章节。');
    if (this.web?.bookId === book.id && this.reader && !this.reader.isClosed()) return;
    if (book.format === 'pdf') throw new Error('首版暂不支持 PDF 正文阅读。');
    if (!book.url) {
      const result = await this.search(book.title);
      book.url = result.books.find((item) => item.id === book.id)?.url || '';
    }
    const url = new URL(book.url || BASE, BASE);
    if (url.origin !== BASE || !url.pathname.startsWith('/web/reader/')) {
      throw new Error('这本书暂未取得阅读链接，可从搜索结果进入。');
    }
    book.url = url.href;
    if (this.reader && !this.reader.isClosed()) await this.reader.close();
    this.web = null;
    this.reader = await this.session.context.newPage();
    const response = await this.reader.goto(url.href, { waitUntil: 'domcontentloaded' });
    if (!response?.ok()) throw new Error('阅读页加载失败，请稍后重试。');
    // 网页会改写初始化对象，目录和云端进度只能从原始响应读取。
    const meta = initialState(await response.text()).reader;
    if (meta?.bookInfo?.format === 'pdf') throw new Error('首版暂不支持 PDF 正文阅读。');
    if (!Array.isArray(meta?.chapterInfos) || !meta.chapterInfos.length) {
      throw new Error('未取得书籍目录，请刷新书籍列表后重新打开。');
    }
    const chapters = meta.chapterInfos.map((chapter) => ({
      uid: chapter.chapterUid,
      title: chapter.title,
      level: chapter.level || 1,
      wordCount: chapter.wordCount,
      sections: chapter.anchors?.map((anchor) => anchor.title ?? ''),
    }));
    // 网页把章内锚点也列为目录行，终端和缓存仍以 chapterUid 为单位。
    const catalogOffsets = [0];
    for (const chapter of meta.chapterInfos) {
      catalogOffsets.push(catalogOffsets.at(-1) + 1 + (chapter.anchors?.length ?? 0));
    }
    const progress = meta.progress?.book;
    this.web = {
      bookId: book.id,
      chapters,
      catalogOffsets,
      cloud: progress
        ? {
            chapterUid: progress.chapterUid,
            progress: progress.progress,
            updateTime: progress.updateTime,
          }
        : null,
    };
    book.inShelf = Boolean(meta.isInShelf);
  }

  async webContent() {
    let capture;
    try {
      await this.reader.waitForFunction(
        () =>
          window.__terminalReader?.error ||
          (window.__terminalReader?.content && document.querySelector('.readerFooter')?.getClientRects().length),
        null,
        { timeout: 20000 },
      );
      capture = await this.reader.evaluate(() => window.__terminalReader);
    } catch (error) {
      const reason =
        error.name === 'TimeoutError'
          ? '等待网页正文和页脚加载 20 秒超时'
          : `读取网页正文失败：${error.message.split('\n')[0]}`;
      let loginError = '';
      try {
        await this.session.checkLogin({ timeout: 5000 });
      } catch (error) {
        loginError = `；登录校验：${error.message.split('\n')[0]}`;
      }
      let text = '';
      try {
        text = await this.reader.locator('body').innerText({ timeout: 2000 });
      } catch {
        /* 页面关闭时保留最初的读取错误。 */
      }
      if (/购买后|付费阅读|开通会员|去微信读书 App 阅读/.test(text)) {
        throw new Error(`${reason}；页面出现付费、会员或 App 阅读提示，请在微信读书确认阅读权限${loginError}。`);
      }
      throw new Error(`${reason}${loginError}。可继续翻页或切换到目录选择其他章节。`);
    }
    if (capture.error) throw new Error(`网页正文已到达，但文字提取失败：${capture.error}`);
    return capture.content.blocks;
  }

  async webChapterContent(index, range) {
    const seen = new Set();
    const readPage = async (button) => {
      if (button) {
        await this.reader.evaluate(() => {
          window.__terminalReader.content = null;
          window.__terminalReader.error = null;
        });
        await button.click();
      }
      const blocks = await this.webContent();
      if (await this.reader.locator('.readerFooter_needPay, .readerFooter_trial_end').first().isVisible()) {
        throw new Error('网页出现付费或试读结束提示，未保存不完整正文，请确认阅读权限。');
      }
      await this.reader.evaluate(() => window.scrollTo(0, 0));
      if (!(await this.reader.evaluate(isChapterSelected, range))) {
        throw new Error('读取分页时网页章节发生变化，未保存不完整正文，请重新加载本章。');
      }
      const signature = JSON.stringify(blocks);
      if (seen.has(signature)) throw new Error('网页分页正文重复，未保存不完整正文，请重新加载本章。');
      seen.add(signature);
      return blocks;
    };
    const previous = this.reader.getByRole('button', { name: '上一页', exact: true });
    const next = this.reader.getByRole('button', { name: '下一页', exact: true });
    let blocks = await readPage();
    while (await previous.isVisible()) blocks = await readPage(previous);
    seen.clear();
    seen.add(JSON.stringify(blocks));
    const content = [...blocks];
    while (await next.isVisible()) {
      blocks = await readPage(next);
      content.push(...blocks);
    }
    const end = this.reader.getByRole('button', { name: '下一章', exact: true });
    const bookEnd = this.reader.locator('.readerFooter_ending');
    if (!(await end.isVisible()) && !(index === this.web.chapters.length - 1 && (await bookEnd.isVisible()))) {
      throw new Error('尚未确认网页已到章末，未保存不完整正文，请确认阅读权限后重新加载本章。');
    }
    const chapter = this.web.chapters[index];
    return { blocks: content, chapter, integrity: checkChapter(content, chapter) };
  }

  async webChapter(uid, { readContent = true } = {}) {
    const index = this.web.chapters.findIndex((chapter) => String(chapter.uid) === String(uid));
    if (index < 0) throw new Error('网页目录中未找到当前章节，请刷新书籍列表。');
    const catalog = this.reader.locator('.readerCatalog_list_item');
    const offsets = this.web.catalogOffsets;
    const range = { start: offsets[index], end: offsets[index + 1], count: offsets.at(-1) };
    if (await this.reader.evaluate(isChapterSelected, range)) {
      return readContent ? this.webChapterContent(index, range) : undefined;
    }
    if (!(await catalog.first().isVisible())) {
      await this.reader.getByRole('button', { name: '目录', exact: true }).first().click();
    }
    await catalog.first().waitFor({ state: 'visible' });
    if ((await catalog.count()) !== range.count) {
      throw new Error('网页目录与章节数据不一致，请返回书籍列表重新打开。');
    }
    if (!(await this.reader.evaluate(isChapterSelected, range))) {
      await this.reader.evaluate(() => {
        window.__terminalReader.content = null;
        window.__terminalReader.error = null;
      });
    }
    await catalog.nth(range.start).click();
    try {
      await this.reader.waitForFunction(isChapterSelected, range, { timeout: 15000 });
    } catch (error) {
      throw new Error(`已点击网页目录，但等待选中目标章节失败：${error.message.split('\n')[0]}`);
    }
    return readContent ? this.webChapterContent(index, range) : undefined;
  }

  async supplementCatalog() {
    await this.session.ready;
    if (!this.session.authenticated || this.session.userId !== this.current.userId) return false;
    await this.syncTask;
    try {
      await this.ensureWeb(this.current.book);
    } catch {
      // 目录不可用时仍可离线阅读，按已有信息标明校验状态。
      return false;
    }
    // 旧目录顺序可能不同，按 UID 一次补齐，避免每打开一章都重写整本缓存。
    const byUid = new Map(this.web.chapters.map((item) => [String(item.uid), item]));
    let changed = false;
    for (const chapter of this.current.chapters) {
      const info = byUid.get(String(chapter.uid));
      if (!info) continue;
      if (!chapter.sections && info.sections) {
        chapter.sections = info.sections;
        changed = true;
      }
      if (!chapter.wordCount && info.wordCount) {
        chapter.wordCount = info.wordCount;
        changed = true;
      }
    }
    return changed;
  }

  async fetchChapter(uid, refresh) {
    await this.syncTask;
    if (refresh) this.web = null;
    await this.ensureWeb(this.current.book);
    const result = await this.webChapter(uid);
    if (!result.integrity.suspect) return result;
    this.web = null;
    try {
      await this.ensureWeb(this.current.book);
      return await this.webChapter(uid);
    } catch (error) {
      throw new Error(`正文可疑，${result.integrity.detail}。重新加载失败：${error.message}`);
    }
  }

  async chapter(index, { refresh = false } = {}) {
    if (index < 0 || index >= this.current.chapters.length) throw new Error('已经到达书籍边界。');
    const chapter = this.current.chapters[index];
    const uid = chapter.uid;
    const cached = refresh ? null : await this.cache.get(this.current.userId, this.current.book.id);
    let blocks = cached?.content?.[uid];
    let fromCache = Array.isArray(blocks);
    const enriched = fromCache && (!chapter.sections || !chapter.wordCount) && (await this.supplementCatalog());
    let integrity = fromCache && checkChapter(blocks, chapter);
    if (!fromCache || integrity.suspect) {
      try {
        const result = await this.fetchChapter(uid, refresh);
        if (result.integrity.suspect && (refresh || fromCache)) {
          throw new Error(`重试后正文仍可疑，未更新缓存。${result.integrity.detail}`);
        }
        blocks = result.blocks;
        integrity = result.integrity;
        fromCache = false;
        chapter.wordCount = result.chapter.wordCount;
        chapter.sections = result.chapter.sections;
      } catch (error) {
        if (!fromCache) throw error;
        return {
          ...this.current,
          index,
          blocks,
          fromCache,
          integrity,
          warning: `缓存可疑，重新获取失败：${error.message}`,
        };
      }
      if (this.current.warning?.startsWith(SYNC_WARNING)) this.current.warning = '';
    }
    this.current = { ...this.current, index, blocks, fromCache, integrity };
    if ((!fromCache || enriched) && !integrity.suspect) {
      try {
        await this.cache.put(this.current);
      } catch (error) {
        this.current.warning = `正文已加载，但缓存保存失败：${error.message}`;
      }
    }
    if (fromCache) this.queueSync(uid);
    return this.current;
  }

  queueSync(uid) {
    this.syncUid = uid;
    if (this.syncTask) return;
    this.syncTask = (async () => {
      await this.session.ready;
      if (!this.session.authenticated || this.session.userId !== this.current.userId) {
        this.syncUid = null;
        return;
      }
      while (this.syncUid !== null) {
        const target = this.syncUid;
        this.syncUid = null;
        await this.ensureWeb(this.current.book);
        await this.webChapter(target, { readContent: false });
        if (this.current.warning?.startsWith(SYNC_WARNING)) this.current.warning = '';
      }
    })()
      .catch((error) => {
        this.syncUid = null;
        if (this.current) this.current.warning = `${SYNC_WARNING}${error.message.split('\n')[0]}`;
      })
      .finally(() => {
        this.syncTask = null;
      });
  }
}
