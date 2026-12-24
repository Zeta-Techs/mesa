-- 不经 Quarto 直接调 Pandoc 时，补上 Quarto 自己做的几件事（render_without_quarto.py 用）：
-- 1. 把 YAML 里 format.pdf / format.docx 下的设置提到顶层；
-- 2. 给图、表、公式、章节编号，把 @fig-x、@tbl-x、@eq-x、@sec-x 换成「Figure 1」这类文字；
-- 3. 图片的 out-width 换成 Pandoc 认的 width。
-- 要排在 citeproc 之前，否则 @fig-x 会被当成文献键。

local TARGET = FORMAT:match("docx") and "docx" or "pdf"
local KINDS = { "fig", "tbl", "eq", "sec" }
local NAMES = { fig = "Figure", tbl = "Table", eq = "Equation", sec = "Section" }
local NAMES_ZH = { fig = "图", tbl = "表", eq = "式", sec = "章节" }

local labels, counts = {}, { fig = 0, tbl = 0, eq = 0 }
local names = NAMES

local function kind_of(id)
  for _, kind in ipairs(KINDS) do
    if id:sub(1, #kind + 1) == kind .. "-" then return kind end
  end
end

local function lift_settings(meta)
  local settings = meta.format and meta.format[TARGET]
  if pandoc.utils.type(settings) == "table" then
    for key, value in pairs(settings) do
      -- include-in-header 由脚本按原文取出后用 -H 传：这里已被当成 Markdown 解析过，换行和注释会坏
      if key ~= "include-in-header" and meta[key] == nil then meta[key] = value end
    end
  end
  meta.format = nil
  return meta
end

local function register(kind, id)
  counts[kind] = counts[kind] + 1
  if id ~= "" then labels[id] = tostring(counts[kind]) end
  return counts[kind]
end

local function prefix_caption(block, kind, number)
  if TARGET ~= "docx" then return end -- LaTeX 的 \caption 自己编号
  local first = block.caption.long[1]
  if not first then return end
  first.content:insert(1, pandoc.Space())
  first.content:insert(1, pandoc.Str(names[kind] .. "\u{a0}" .. number .. ":"))
end

-- 表题末尾的 {#tbl-x}：Pandoc 版本不同，可能已进属性，也可能还是一段普通文字
local function caption_id(block)
  if block.identifier ~= "" then return block.identifier end
  local last = block.caption.long[#block.caption.long]
  local text = last and last.content and last.content[#last.content]
  local id = text and text.t == "Str" and text.text:match("^{#([%w_%-]+)}$")
  if not id then return "" end
  last.content:remove(#last.content)
  if #last.content > 0 and last.content[#last.content].t == "Space" then last.content:remove(#last.content) end
  block.identifier = id
  return id
end

local function number_block(kind)
  return function(block)
    local id = caption_id(block)
    local captioned = #block.caption.long > 0
    -- LaTeX 给每个有题注的图表编号；Word 与 Quarto 一致，只给有标签的编号
    if id == "" and (TARGET == "docx" or not captioned) then return block end
    prefix_caption(block, kind, register(kind, id))
    return block
  end
end

local function number_equation(para)
  local n = #para.content
  local id = n >= 2 and para.content[n].t == "Str" and para.content[n].text:match("^{#(eq%-[%w_%-]+)}$")
  if not id then return nil end
  local math
  for _, inline in ipairs(para.content) do
    if inline.t == "Math" and inline.mathtype == "DisplayMath" then math = inline end
  end
  if not math then return nil end
  local number = register("eq", id)
  if TARGET == "pdf" then
    -- equation 环境里不能有空行
    local body = math.text:gsub("^%s+", ""):gsub("%s+$", "")
    return pandoc.RawBlock("latex", "\\begin{equation}\\label{" .. id .. "}\n" .. body .. "\n\\end{equation}")
  end
  return pandoc.Para({ math, pandoc.Space(), pandoc.Str("(" .. number .. ")") })
end

local function number_sections(blocks)
  local stack = {}
  for _, block in ipairs(blocks) do
    if block.t == "Header" and not block.classes:includes("unnumbered") then
      for level = 1, block.level do stack[level] = stack[level] or 0 end
      stack[block.level] = stack[block.level] + 1
      for level = block.level + 1, #stack do stack[level] = nil end
      labels[block.identifier] = table.concat(stack, ".")
    end
  end
end

local function resolve(cite)
  local out = pandoc.List()
  for index, citation in ipairs(cite.citations) do
    local kind = kind_of(citation.id)
    if not kind then return nil end
    if index > 1 then out:insert(pandoc.Str(",")); out:insert(pandoc.Space()) end
    local number = labels[citation.id]
    if number then
      local text = citation.mode == "SuppressAuthor" and number or (names[kind] .. "\u{a0}" .. number)
      out:insert(pandoc.Link({ pandoc.Str(text) }, "#" .. citation.id))
    else
      io.stderr:write("[交叉引用] 找不到 @" .. citation.id .. "\n")
      out:insert(pandoc.Strong({ pandoc.Str("?@" .. citation.id) }))
    end
  end
  return out
end

function Pandoc(doc)
  local lang = doc.meta.lang and pandoc.utils.stringify(doc.meta.lang) or ""
  if lang:match("^zh") then names = NAMES_ZH end
  doc.meta = lift_settings(doc.meta)
  number_sections(doc.blocks)
  doc = doc:walk({
    Image = function(image)
      local width = image.attributes["out-width"]
      if width then
        image.attributes["out-width"] = nil
        image.attributes.width = image.attributes.width or width
      end
      return image
    end,
  })
  doc = doc:walk({ Figure = number_block("fig"), Table = number_block("tbl"), Para = number_equation })
  return doc:walk({ Cite = resolve })
end
