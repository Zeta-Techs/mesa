/**
 * 项目地图（2026-11-05，docs/design-assistant-intake.md §3.2）：把后端 `project_file_map` 列出的文件拼成给项目助手看的一段文字。
 * 只有路径、大小、修改时间，不读内容；文件多的目录折成一行摘要（几个文件、什么类型、最近改在哪天）再列最新的几个；
 * 另列「最近改动」，上次问以来新出现或改过的标「新」。纯逻辑，配 tests/project-map.test.ts。
 */

export interface MapEntry {
  path: string;
  size: number;
  modifiedMs: number;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}
