// ===== Aho-Corasick 多模式匹配自动机 =====
// 匹配复杂度 O(文本长度 + 命中数)，与模式串(过滤词)数量无关——百万级过滤词仍毫秒匹配
// 中文按 Unicode 码点迭代（for...of），转移表用 Map，支持任意字符
'use strict';

class AhoCorasick {
  constructor() {
    this.root = { ch: new Map(), fail: null, out: [] };
    this.words = []; // [{ word, wordLower, category, library }]
    this.built = false;
  }

  // 构建自动机：words = [{ word, wordLower, category, library }]
  build(words) {
    this.root = { ch: new Map(), fail: null, out: [] };
    this.words = [];
    // 1. 建 trie（按 wordLower 插入），跳过空/非字符串词；兼容 wordLower/word_lower 字段名
    for (let i = 0; i < words.length; i++) {
      const text = words[i].wordLower || words[i].word_lower;
      if (typeof text !== 'string' || !text) continue;
      this.words.push(words[i]);
      const myIdx = this.words.length - 1;
      let node = this.root;
      for (const c of text) {
        let next = node.ch.get(c);
        if (!next) { next = { ch: new Map(), fail: null, out: [] }; node.ch.set(c, next); }
        node = next;
      }
      node.out.push(myIdx);
    }
    // 2. BFS 建 fail 指针
    const queue = [];
    for (const [, node] of this.root.ch) { node.fail = this.root; queue.push(node); }
    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++];
      for (const [c, next] of cur.ch) {
        let f = cur.fail;
        while (f !== this.root && !f.ch.has(c)) f = f.fail;
        const target = f.ch.get(c);
        next.fail = (target && target !== next) ? target : this.root;
        // 合并 fail 节点的 output（后缀链接命中）
        if (next.fail.out.length) next.out = next.out.concat(next.fail.out);
        queue.push(next);
      }
    }
    this.built = true;
  }

  // 匹配单条文本，返回命中的模式串索引数组（去重）
  match(text) {
    if (!this.built) return [];
    const hits = new Set();
    let node = this.root;
    for (const c of text) {
      while (node !== this.root && !node.ch.has(c)) node = node.fail;
      const next = node.ch.get(c);
      node = next || this.root;
      if (node.out.length) for (const idx of node.out) hits.add(idx);
    }
    return hits.size ? [...hits] : [];
  }

  // 批量匹配：items = [{ id, text }]，返回 [{ id, wordIdxs: [匹配的模式串索引] }]
  matchBatch(items) {
    const results = new Array(items.length);
    for (let i = 0; i < items.length; i++) {
      const idxs = this.match(items[i].text);
      results[i] = { id: items[i].id, wordIdxs: idxs };
    }
    return results;
  }

  get size() { return this.words.length; }
}

module.exports = { AhoCorasick };