import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  applyDictationTerms,
  DICTATION_TERMS_MAX_CHARS,
  parseDictationTerms,
} from "../src/dictation-dictionary.ts";

const fix = (dict: string, text: string) => applyDictationTerms(text, parseDictationTerms(dict));

test("词典每行一个词，等号右边是听错的写法；空行和只有等号的行跳过", () => {
  assert.deepEqual(parseDictationTerms("PyTorch\r\n\n类器官 = 类七关、雷器官，累气管\n= 没有词\nA＝B"), [
    { word: "PyTorch", aliases: [] },
    { word: "类器官", aliases: ["类七关", "雷器官", "累气管"] },
    { word: "A", aliases: ["B"] },
  ]);
  assert.deepEqual(parseDictationTerms(undefined), []);
});

test("英文词认得大小写、空格和连字符不同的写法", () => {
  assert.equal(fix("PyTorch\nCRISPR-Cas9", "用 py torch 跑，再看 crispr cas 9 的结果"), "用 PyTorch 跑，再看 CRISPR-Cas9 的结果");
  assert.equal(fix("PyTorch", "用PY-TORCH训练"), "用PyTorch训练");
});

test("英文词只在完整的词上改，不动别的词里的片段", () => {
  assert.equal(fix("RNA", "external journal"), "external journal");
  assert.equal(fix("Cas", "case 和 cas"), "case 和 Cas");
  assert.equal(fix("R", "our data，用 r 画图"), "our data，用 R 画图");
});

test("中文听错的写法照词典改；没写的同音字不猜", () => {
  assert.equal(fix("小肠类器官 = 小肠类七关", "培养小肠类七关三天"), "培养小肠类器官三天");
  assert.equal(fix("小肠类器官", "培养小肠类七关三天"), "培养小肠类七关三天");
});

test("长的写法优先，改过的内容不再二次替换", () => {
  assert.equal(fix("RNA\nmRNA\nscRNA-seq", "scrna seq 和 mrna、rna"), "scRNA-seq 和 mRNA、RNA");
  assert.equal(fix("甲 = 乙\n丙 = 甲", "乙"), "甲", "乙改成甲之后，不再把甲当成丙的错写");
});

test("词里的符号按原样匹配，不当正则；空词典原样返回", () => {
  assert.equal(fix("C++", "学 c++ 语言"), "学 C++ 语言");
  assert.equal(fix("α-SMA (小鼠) = 阿尔法sma", "测阿尔法 SMA 表达"), "测α-SMA (小鼠) 表达");
  assert.equal(fix("", "原文 a.b"), "原文 a.b");
});

test("长度上限与后端同值", () => {
  const rs = readFileSync(new URL("../src-tauri/src/settings.rs", import.meta.url), "utf8");
  const m = rs.match(/DICTATION_TERMS_MAX_CHARS: usize = (\d+);/);
  assert.equal(Number(m?.[1]), DICTATION_TERMS_MAX_CHARS);
});
