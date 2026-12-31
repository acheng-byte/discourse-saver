// Discourse Saver - Background Script V4.3.5
// 处理飞书/Notion API请求（解决CORS问题）+ 动态脚本注入
// V3.5: 支持上传MD文件作为附件
// V3.5.2: 支持飞书国内版和Lark国际版
// V3.5.3: 配合 content.js 支持评论书签功能
// V4.0.1: 新增 Notion Database 保存功能
// V4.0.2: 修复 Notion 内容换行问题
// V4.0.3: Notion 支持视频嵌入（YouTube/Bilibili/Vimeo）+ 链接预览（bookmark）
// V4.0.4: 配合 content.js 修复视频封面重复问题
// V4.0.5: Notion 支持更多视频平台（优酷/TikTok/QQ视频/西瓜/Facebook），非原生平台使用bookmark
// V3.5.4: 版本同步
// V3.5.5: 修复飞书记录搜索 - 改用标题搜索（超链接字段contains不搜索URL）
// V3.5.12: 增强飞书测试连接 - 验证必需字段是否存在及类型是否正确
// V3.5.13: 增强错误提示 - 针对常见配置错误给出友好提示
// V3.6.0: 支持所有 Discourse 论坛 - 自动检测 + 自定义站点管理
// V4.2.6: 飞书HTML附件上传 + 大内容批处理优化
// V4.3.5: 版本同步

// 点击扩展图标时打开选项页
if (chrome.action?.onClicked) {
  chrome.action.onClicked.addListener(() => {
    chrome.runtime.openOptionsPage();
  });
}

// ==================== 运行日志管理器 ====================
const LOG_MAX_ENTRIES = 1000;
const LOG_STORAGE_KEY = 'runtimeLogs';
let logBuffer = [];       // 内存缓冲区
let logFlushTimer = null; // 定时刷写计时器

// 写入一条日志
function addLog(level, source, message) {
  const entry = {
    t: Date.now(),
    l: level,   // INFO | WARN | ERROR
    s: source,  // detector | background | content
    m: message
  };
  logBuffer.push(entry);
  // 达到 10 条或无计时器时，安排刷写
  if (logBuffer.length >= 10) {
    flushLogs();
  } else if (!logFlushTimer) {
    logFlushTimer = setTimeout(flushLogs, 3000);
  }
}

// 将缓冲区刷写到 chrome.storage.local
async function flushLogs() {
  if (logFlushTimer) {
    clearTimeout(logFlushTimer);
    logFlushTimer = null;
  }
  if (logBuffer.length === 0) return;

  const batch = logBuffer.splice(0);
  try {
    const data = await chrome.storage.local.get({ [LOG_STORAGE_KEY]: [] });
    let logs = data[LOG_STORAGE_KEY];
    logs.push(...batch);
    // FIFO：超过上限时截断最旧的
    if (logs.length > LOG_MAX_ENTRIES) {
      logs = logs.slice(logs.length - LOG_MAX_ENTRIES);
    }
    await chrome.storage.local.set({ [LOG_STORAGE_KEY]: logs });
  } catch (err) {
    console.error('[Discourse Saver] 日志刷写失败:', err);
  }
}

// background 自身的日志快捷方法
function bgLog(level, message) {
  addLog(level, 'background', message);
}

// API 域名映射
const API_DOMAINS = {
  feishu: 'https://open.feishu.cn',
  lark: 'https://open.larksuite.com'
};

// 飞书多行文本字段限制
const FEISHU_TEXT_FIELD_LIMIT = 100000;

// 值得保留的链接域名（视频、代码仓库、论坛等）
const VALUABLE_LINK_DOMAINS = [
  // Discourse 论坛
  'linux.do',
  'meta.discourse.org',
  'community.openai.com',
  'forum.cursor.com',
  'discuss.pytorch.org',
  'discuss.tensorflow.org',
  'forum.obsidian.md',
  'forum.affinity.serif.com',
  // 视频平台
  'youtube.com', 'youtu.be', 'www.youtube.com',
  'bilibili.com', 'www.bilibili.com', 'b23.tv',
  'vimeo.com', 'www.vimeo.com',
  'youku.com', 'v.youku.com',
  'iqiyi.com', 'www.iqiyi.com',
  'qq.com', 'v.qq.com',
  'douyin.com', 'www.douyin.com',
  'tiktok.com', 'www.tiktok.com',
  'ixigua.com', 'www.ixigua.com',
  // 代码仓库
  'github.com', 'www.github.com',
  'gitlab.com', 'www.gitlab.com',
  'gitee.com', 'www.gitee.com',
  'bitbucket.org', 'www.bitbucket.org',
  'codeberg.org',
  'sr.ht',
  // 技术文档/问答
  'stackoverflow.com', 'www.stackoverflow.com',
  'gist.github.com',
  'codesandbox.io',
  'codepen.io',
  'jsfiddle.net',
  'replit.com',
  // 其他有价值的链接
  'huggingface.co',
  'kaggle.com', 'www.kaggle.com',
  'arxiv.org',
  'doi.org'
  ,
  // 飞书/Lark 文档链接（云文档回写回退到正文时必须保留）
  'feishu.cn', 'www.feishu.cn', 'open.feishu.cn',
  'larksuite.com', 'www.larksuite.com', 'open.larksuite.com'
];

// 检查URL是否为值得保留的链接
function isValuableLink(url) {
  try {
    const urlObj = new URL(url);
    const hostname = urlObj.hostname.toLowerCase();
    return VALUABLE_LINK_DOMAINS.some(domain =>
      hostname === domain || hostname.endsWith('.' + domain)
    );
  } catch {
    return false;
  }
}

// 统一清理飞书接口中的非法字符，避免 URL/文本字段转换失败
function sanitizeForFeishuValue(input, maxLen = 5000) {
  let text = (input === null || input === undefined) ? '' : String(input);
  text = text
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/[\u200B-\u200D\uFEFF\u2028\u2029]/g, '')
    .replace(/\uFFFD/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
  if (maxLen > 0 && text.length > maxLen) {
    text = text.substring(0, maxLen);
  }
  return text;
}

// 统一文件名清理函数（适用于 Obsidian/百度网盘/WebDAV 等）
// 非法字符规则：
// - Windows 文件系统: \ / : * ? " < > | + 控制字符 (U+0000-U+001F)
// - 百度网盘: 同 Windows 规则
// - WebDAV: 取决于服务器，按 Windows 规则处理最安全
// - Obsidian: 本地文件系统，遵循操作系统规则
// 另外还需处理 Windows 保留名: CON, PRN, AUX, NUL, COM1-9, LPT1-9
function sanitizeFilename(input, maxLen = 100) {
  // Windows 保留名（不区分大小写，可带扩展名）
  const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

  let name = (input === null || input === undefined) ? '' : String(input);

  // 1. 替换非法字符为下划线
  // 非法字符: \ / : * ? " < > | 和控制字符
  name = name
    .replace(/[<>:"\/\\|?*\u0000-\u001F]/g, '_')
    // 2. 合并连续空白为单个空格
    .replace(/\s+/g, ' ')
    // 3. 去除首尾空白和点号
    .replace(/^[\s.]+|[\s.]+$/g, '')
    // 4. 截断到指定长度
    .substring(0, maxLen);

  // 5. 处理 Windows 保留名
  if (WINDOWS_RESERVED.test(name)) {
    name = '_' + name;
  }

  // 6. 如果清理后为空，使用默认名
  if (!name) {
    name = 'untitled';
  }

  return name;
}

// 清理和验证飞书多行文本内容
function sanitizeFeishuTextContent(content) {
  if (!content || typeof content !== 'string') {
    return '';
  }

  // 1. 移除不可见控制字符（保留换行、回车和制表符）
  let sanitized = content.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');

  // 2. 移除 Unicode 特殊字符（如零宽字符、特殊换行符）
  sanitized = sanitized.replace(/[\u200B-\u200D\uFEFF\u2028\u2029]/g, '');

  // 3. 标准化换行符（将 \r\n 或 \r 统一为 \n）
  sanitized = sanitized.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  // 4. 移除图片链接（太占空间），只保留alt文本
  sanitized = sanitized.replace(/!\[([^\]]*)\]\([^)]+\)/g, (match, alt) => {
    // 如果有alt文本，显示为 [图片: alt]，否则直接移除
    const cleanAlt = alt.trim();
    return cleanAlt ? `[图片: ${cleanAlt}]` : '';
  });

  // 5. 处理普通链接 - 只保留有价值的链接
  sanitized = sanitized.replace(/\[([^\]]*)\]\(([^)]+)\)/g, (match, text, url) => {
    const cleanUrl = url.trim();
    const cleanText = text.trim();

    if (isValuableLink(cleanUrl)) {
      // 有价值的链接：保留文本和URL
      return cleanText ? `${cleanText}: ${cleanUrl}` : cleanUrl;
    } else {
      // 普通链接：只保留文本
      return cleanText || '';
    }
  });

  // 6. 处理裸链接（没有markdown格式的URL）
  sanitized = sanitized.replace(/(?<![(\[])(https?:\/\/[^\s\[\]()]+)(?![)\]])/g, (match, url) => {
    if (isValuableLink(url)) {
      return url; // 保留有价值的链接
    } else {
      return ''; // 移除其他链接
    }
  });

  // 7. 移除连续多个换行（保留最多2个）
  sanitized = sanitized.replace(/\n{3,}/g, '\n\n');

  // 8. 移除多余的空格
  sanitized = sanitized.replace(/[ \t]+/g, ' ');
  sanitized = sanitized.replace(/^ +| +$/gm, '');

  // 9. 检查长度限制
  if (sanitized.length > FEISHU_TEXT_FIELD_LIMIT) {
    console.warn(`[Discourse Saver→飞书] 内容超过${FEISHU_TEXT_FIELD_LIMIT}字符限制，当前${sanitized.length}字符，将截断`);
    sanitized = sanitized.substring(0, FEISHU_TEXT_FIELD_LIMIT - 100) + '\n\n... (内容过长，已截断)';
  }

  return sanitizeForFeishuValue(sanitized, FEISHU_TEXT_FIELD_LIMIT);
}

// 获取 API 基础 URL
function getApiBaseUrl(apiDomain) {
  return API_DOMAINS[apiDomain] || API_DOMAINS.feishu;
}

// 规范化 URL，确保飞书 URL 字段可接受
function normalizeFeishuUrl(url) {
  if (!url || typeof url !== 'string') return '';
  const trimmed = sanitizeForFeishuValue(url, 2048)
    .replace(/[),.;]+$/g, ''); // 去掉常见尾随符号，避免 URLFieldConvFail
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^\/\//.test(trimmed)) return 'https:' + trimmed;
  return '';
}

function asBool(v, defaultValue = false) {
  if (v === true || v === false) return v;
  if (v === 1 || v === '1') return true;
  if (v === 0 || v === '0') return false;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'true') return true;
    if (s === 'false') return false;
  }
  return defaultValue;
}

// 根据飞书字段类型构造"链接"字段：
// - URL(15): 传纯字符串，兼容性最好
// - TEXT(1): 传 "标题 - URL" 文本
// - 其他: 回退传纯 URL 字符串
function buildFeishuLinkFieldValue(postData, linkFieldType) {
  const safeUrl = normalizeFeishuUrl(postData?.url || '');
  const safeTitle = sanitizeForFeishuValue(postData?.title || '', 500);
  if (!safeUrl) return safeTitle || '';

  if (linkFieldType === 15) {
    // URL 字段优先用对象格式，减少 URLFieldConvFail 命中概率
    return { link: safeUrl, text: safeTitle || safeUrl };
  }
  if (linkFieldType === 1) {
    return safeTitle ? `${safeTitle} - ${safeUrl}` : safeUrl;
  }
  return safeUrl;
}

// 根据飞书字段类型构造"作者"字段：
// - URL(15): 优先写作者主页链接；无主页则回退帖子链接
// - TEXT(1): 写作者名；若有主页则附加在后面
// - 其他: 回退作者名
function buildFeishuAuthorFieldValue(postData, authorFieldType) {
  const authorName = sanitizeForFeishuValue(postData?.author || '', 300) || '未知作者';
  const authorUrl = normalizeFeishuUrl(postData?.authorUrl || '');

  if (authorFieldType === 15) {
    // 与用户提供的 raw 版脚本保持一致：超链接字段写 {link,text}
    if (authorUrl) return { link: authorUrl, text: authorName };
    return null;
  }
  if (authorFieldType === 1) {
    return authorUrl ? `${authorName} - ${authorUrl}` : authorName;
  }
  return authorName;
}

function buildFeishuUrlValueCandidates(url, text) {
  const safeUrl = normalizeFeishuUrl(url || '');
  const safeText = sanitizeForFeishuValue(text || '', 300);
  if (!safeUrl) return [];
  const label = safeText || safeUrl;
  return [
    safeUrl,
    { link: safeUrl, text: label },
    [{ link: safeUrl, text: label }],
    { text: label, link: safeUrl }
  ];
}

const NO_CHANGE = '__DS_NO_CHANGE__';

function getFieldValueFormat(value) {
  if (Array.isArray(value)) return 'array';
  if (value && typeof value === 'object') return 'object';
  return 'string';
}

function normalizeMarkdownTableSeparators(markdown) {
  const lines = String(markdown || '').split('\n');
  let inCodeFence = false;

  const isTableRow = (line) => /^\s*\|.+\|\s*$/.test(line);
  const isWeakSeparator = (line) => /^\s*\|(?:\s*\|)+\s*$/.test(line);
  const isValidSeparator = (line) => /^\s*\|(?:\s*:?-{3,}:?\s*\|)+\s*$/.test(line);
  const getColumnCount = (line) => {
    const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
    return trimmed.split('|').length;
  };

  for (let i = 0; i < lines.length - 1; i++) {
    const current = lines[i];
    const next = lines[i + 1];
    if (/^\s*```/.test(current)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;

    if (isTableRow(current) && isWeakSeparator(next) && !isValidSeparator(next)) {
      const cols = Math.max(1, getColumnCount(current));
      lines[i + 1] = `|${Array(cols).fill(' --- ').join('|')}|`;
    }
  }

  return lines.join('\n');
}

// 兼容不同命名的"云文档链接"字段
function findFeishuCloudDocFieldName(fieldTypeMap) {
  if (!fieldTypeMap || typeof fieldTypeMap !== 'object') return null;
  const exact = ['云文档链接', '云文档', '文档链接', 'Cloud Doc Link', 'Doc Link', 'doc_link'];
  for (const name of exact) {
    if (fieldTypeMap[name] !== undefined) return name;
  }
  const names = Object.keys(fieldTypeMap);
  return names.find(n => /云文档|文档|doc/i.test(n) && /链接|link|url/i.test(n)) || null;
}

// 获取飞书数据表字段映射（field_name -> type）
async function getFeishuFieldTypeMap(token, appToken, tableId, apiDomain = 'feishu') {
  const baseUrl = getApiBaseUrl(apiDomain);
  const apiUrl = `${baseUrl}/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/fields?page_size=500`;
  const response = await fetch(apiUrl, {
    method: 'GET',
    cache: 'no-store',
    headers: {
      'Authorization': `Bearer ${token}`
    }
  });
  const data = await safeParseJson(response, '获取字段列表');
  if (data.code !== 0) {
    throw new Error(parseFeishuError(data.code, data.msg, '获取字段列表'));
  }
  const map = {};
  const items = data?.data?.items || [];
  for (const f of items) {
    if (f?.field_name) map[f.field_name] = f?.type;
  }
  return map;
}

function sanitizeCloudDocMarkdown(markdown, title = '') {
  if (!markdown || typeof markdown !== 'string') return '# 空内容\n';
  let result = sanitizeForFeishuValue(markdown, 0);
  result = result.replace(/^---\n[\s\S]*?\n---\n*/m, '');
  if (title && title.trim()) {
    const escaped = sanitizeForFeishuValue(title, 500).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(new RegExp(`^#\\s+${escaped}\\s*\\n+`, 'm'), '');
  }
  result = result.replace(/(^|\n)\s*\.\s*!\[/g, '$1![');
  result = result.replace(
    /!\[([^\]]*)\]\((https?:\/\/[^\s)]+\.webp(?:\?[^\s)]*)?)\)/gi,
    (_m, alt, url) => `<img src="${url}" alt="${String(alt || '').replace(/"/g, '&quot;')}" />`
  );
  // 部分论坛导出的表格分隔行是 "| | | |"（非标准），先规范化，避免飞书导入后变成纯文本
  result = normalizeMarkdownTableSeparators(result);
  result = result.replace(/\n{4,}/g, '\n\n\n');
  return result.trim() || '# 空内容\n';
}

function getFeishuDocHost(apiDomain = 'feishu') {
  return apiDomain === 'lark' ? 'https://www.larksuite.com' : 'https://www.feishu.cn';
}

function createClientToken() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return `ds-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function splitTextForDocBlocks(text, maxLen = 1800, maxBlocks = 80) {
  const source = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim() || '空内容';
  const paragraphs = source.split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
  const chunks = [];

  for (const paragraph of paragraphs) {
    let remaining = paragraph;
    while (remaining.length > 0) {
      chunks.push(remaining.slice(0, maxLen));
      remaining = remaining.slice(maxLen);
      if (chunks.length >= maxBlocks) break;
    }
    if (chunks.length >= maxBlocks) break;
  }

  if (chunks.length === 0) chunks.push('空内容');
  if (source.length > chunks.join('\n\n').length && chunks.length >= maxBlocks) {
    chunks[chunks.length - 1] += '\n\n...（内容过长，已截断）';
  }
  return chunks;
}

async function getFeishuRootFolderToken(token, apiDomain = 'feishu') {
  const baseUrl = getApiBaseUrl(apiDomain);
  const response = await fetch(`${baseUrl}/open-apis/drive/explorer/v2/root_folder/meta`, {
    method: 'GET',
    headers: {
      'Authorization': `Bearer ${token}`
    }
  });
  const data = await safeParseJson(response, '获取飞书根目录 token');
  if (data.code !== 0 || !data?.data?.token) {
    throw new Error(`获取飞书根目录 token 失败: ${data.msg || '未知错误'}`);
  }
  return data.data.token;
}

async function uploadCloudDocSourceMd(token, title, mdContent, folderToken, apiDomain = 'feishu') {
  const baseUrl = getApiBaseUrl(apiDomain);
  const safeTitle = (title || 'Discourse-Post')
    .replace(/[《》<>:"/\\|?*]/g, '')
    .replace(/\s+/g, '-')
    .substring(0, 100) || 'Discourse-Post';
  const fileName = `${safeTitle}.md`;
  const blob = new Blob([mdContent], { type: 'text/markdown; charset=utf-8' });
  const formData = new FormData();
  formData.append('file', blob, fileName);
  formData.append('file_name', fileName);
  formData.append('parent_type', 'explorer');
  formData.append('parent_node', folderToken);
  formData.append('size', String(blob.size));

  const response = await fetch(`${baseUrl}/open-apis/drive/v1/files/upload_all`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`
    },
    body: formData
  });
  const data = await safeParseJson(response, '上传云文档导入源文件');
  if (data.code !== 0 || !data?.data?.file_token) {
    throw new Error(`上传云文档导入源文件失败: ${data.msg || '未知错误'}`);
  }
  return data.data.file_token;
}

async function createFeishuCloudDocDirect(token, title, markdownContent, apiDomain = 'feishu') {
  const baseUrl = getApiBaseUrl(apiDomain);
  const safeTitle = sanitizeForFeishuValue(title || 'Discourse-Post', 120)
    .replace(/[《》<>:"/\\|?*]/g, '')
    .replace(/\s+/g, '-')
    .substring(0, 100) || 'Discourse-Post';
  const normalizedMd = sanitizeCloudDocMarkdown(markdownContent, title);

  let folderToken = '';
  try {
    folderToken = await getFeishuRootFolderToken(token, apiDomain);
  } catch (e) {
    bgLog('WARN', `[feishu] 直接创建云文档未获取到根目录 token，将创建到默认位置: ${e.message}`);
  }

  const createBody = folderToken ? { title: safeTitle, folder_token: folderToken } : { title: safeTitle };
  const createResp = await fetch(`${baseUrl}/open-apis/docx/v1/documents`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Authorization': `Bearer ${token}`
    },
    body: JSON.stringify(createBody)
  });
  const createData = await safeParseJson(createResp, '直接创建飞书云文档');
  if (createData.code !== 0) {
    throw new Error(`直接创建飞书云文档失败: ${createData.msg || '未知错误'}`);
  }

  const documentId = createData?.data?.document?.document_id || createData?.data?.document_id || createData?.data?.token;
  if (!documentId) {
    throw new Error('直接创建飞书云文档成功但未返回 document_id');
  }

  const chunks = splitTextForDocBlocks(normalizedMd);
  const children = chunks.map(content => ({
    block_type: 2,
    text: {
      elements: [{
        text_run: { content }
      }]
    }
  }));

  const writeResp = await fetch(`${baseUrl}/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(documentId)}/children?client_token=${encodeURIComponent(createClientToken())}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Authorization': `Bearer ${token}`
    },
    body: JSON.stringify({ children, index: 0 })
  });
  const writeData = await safeParseJson(writeResp, '直接写入飞书云文档');
  if (writeData.code !== 0) {
    throw new Error(`直接写入飞书云文档失败: ${writeData.msg || '未知错误'}`);
  }

  const url = createData?.data?.document?.url || createData?.data?.url || `${getFeishuDocHost(apiDomain)}/docx/${documentId}`;
  bgLog('INFO', `[feishu] 直接创建云文档成功: document_id=${documentId}, blocks=${children.length}`);
  return { url };
}

// 按用户提供脚本标准：upload md -> import_tasks(type=docx) -> 轮询 ticket 拿 url
async function createFeishuCloudDoc(token, title, markdownContent, apiDomain = 'feishu') {
  try {
    const baseUrl = getApiBaseUrl(apiDomain);
    const safeTitle = sanitizeForFeishuValue(title || 'Discourse-Post', 120)
      .replace(/[《》<>:"/\\|?*]/g, '')
      .replace(/\s+/g, '-')
      .substring(0, 100) || 'Discourse-Post';
    const normalizedMd = sanitizeCloudDocMarkdown(markdownContent, title);
    const folderToken = await getFeishuRootFolderToken(token, apiDomain);
    const mdToken = await uploadCloudDocSourceMd(token, safeTitle, normalizedMd, folderToken, apiDomain);

    const createResp = await fetch(`${baseUrl}/open-apis/drive/v1/import_tasks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({
        file_extension: 'md',
        file_token: mdToken,
        type: 'docx',
        file_name: safeTitle,
        point: { mount_type: 1, mount_key: folderToken }
      })
    });
    const createData = await safeParseJson(createResp, '创建云文档导入任务');
    if (createData.code !== 0 || !createData?.data?.ticket) {
      throw new Error(`创建云文档导入任务失败: ${createData.msg || '未知错误'}`);
    }

    const ticket = createData.data.ticket;
    bgLog('INFO', `[feishu] 云文档导入任务已创建: ticket=${ticket}`);
    const contentLength = normalizedMd.length;
    let maxAttempts = 90;
    let intervalMs = 1000;
    if (contentLength >= 120000) { maxAttempts = 150; intervalMs = 1200; }
    if (contentLength >= 300000) { maxAttempts = 180; intervalMs = 1500; }

    for (let i = 0; i < maxAttempts; i++) {
      await new Promise(r => setTimeout(r, intervalMs));
      const statusResp = await fetch(`${baseUrl}/open-apis/drive/v1/import_tasks/${encodeURIComponent(ticket)}`, {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${token}`
        }
      });
      const statusData = await safeParseJson(statusResp, '查询云文档导入结果');
      if (statusData.code !== 0) {
        throw new Error(`查询云文档导入结果失败: ${statusData.msg || '未知错误'}`);
      }
      const job = statusData?.data?.result;
      if (job?.job_status === 0) {
        if (!job.url) throw new Error('导入成功但未返回云文档链接');
        return { url: job.url };
      }
      if (job?.job_status === 1 || job?.job_status === 2) {
        continue;
      }
      throw new Error(`云文档导入失败: ${job?.job_error_msg || '未知错误'}`);
    }
    throw new Error('云文档导入超时，请稍后重试');
  } catch (e) {
    bgLog('WARN', `[feishu] 云文档导入链路失败，改用直接写入: ${e.message}`);
    return await createFeishuCloudDocDirect(token, title, markdownContent, apiDomain);
  }
}

// 缓存 tenant_access_token（按域名分别缓存）
let feishuTokenCache = {
  feishu: { token: null, expireTime: 0 },
  lark: { token: null, expireTime: 0 }
};

// 飞书错误码映射 - 提供友好的中文提示
const FEISHU_ERROR_CODES = {
  // 认证相关
  10003: {
    msg: 'App ID 或 App Secret 错误',
    hint: '请检查飞书开放平台的应用凭证是否正确复制，注意不要包含多余空格'
  },
  10014: {
    msg: 'App Secret 错误',
    hint: '请重新复制 App Secret，注意 Secret 只显示一次，如果忘记需要重新生成'
  },
  99991663: {
    msg: 'App ID 格式错误',
    hint: 'App ID 应该是 cli_xxxxxx 格式，请检查是否完整复制'
  },
  99991664: {
    msg: 'App Secret 格式错误',
    hint: 'App Secret 格式不正确，请从飞书开放平台重新复制'
  },

  // 权限相关
  1254043: {
    msg: '应用权限不足',
    hint: '请在飞书开放平台添加 bitable:app 权限，并将应用添加为多维表格的协作者'
  },
  1254044: {
    msg: '无访问此文档的权限',
    hint: '请确保已将应用添加为多维表格的「可编辑」协作者'
  },
  1254045: {
    msg: '文档不存在或无权限',
    hint: '请检查 app_token 是否正确，或确认应用已添加为协作者'
  },
  1254607: {
    msg: '数据表不存在',
    hint: 'table_id 错误或数据表已被删除\n\n' +
          '📌 table_id 是【当前数据表】的标识\n' +
          '提取方法：从 URL「?table=」后面的部分\n\n' +
          '⚠️ 一个多维表格可以包含多个数据表：\n' +
          '• 确保你复制的是正确的数据表 ID\n' +
          '• 数据表 ID 以「tbl」开头\n' +
          '• 打开多维表格，点击你要使用的数据表，然后从 URL 复制'
  },

  // 资源相关
  1254301: {
    msg: '多维表格不存在',
    hint: 'app_token 错误\n\n' +
          '📌 app_token 是【整个多维表格文档】的标识\n' +
          '提取方法：从 URL「/base/」后面到「?」之前的部分\n\n' +
          '示例 URL：https://feishu.cn/base/VwGhbxxxxx?table=tblyyy\n' +
          'app_token 应该是：VwGhbxxxxx\n\n' +
          '⚠️ 不要复制整个 URL，只复制对应部分'
  },
  1254302: {
    msg: '数据表不存在',
    hint: 'table_id 错误\n\n' +
          '📌 table_id 是【当前数据表】的标识（以 tbl 开头）\n' +
          '提取方法：从 URL「?table=」后面的部分\n\n' +
          '示例 URL：https://feishu.cn/base/VwGhbxxxxx?table=tblyyyyyyy\n' +
          'table_id 应该是：tblyyyyyyy\n\n' +
          '⚠️ 注意：一个多维表格可以有多个数据表\n' +
          '确保复制的是你要保存数据的那个表的 ID'
  },
  1254006: {
    msg: '找不到指定的多维表格',
    hint: 'app_token 错误\n\n' +
          '📌 请检查 app_token 是否正确\n' +
          '提取方法：从 URL「/base/」后面到「?」之前的部分\n\n' +
          '常见错误：\n' +
          '• 复制了整个 URL 而不是 app_token 部分\n' +
          '• app_token 和 table_id 复制反了\n' +
          '• 复制时包含了多余空格'
  },

  // 字段相关
  1254016: {
    msg: '字段不存在',
    hint: '多维表格中缺少必需字段，请确保创建以下字段：\n' +
          '• 标题（文本）\n' +
          '• 链接（超链接）\n' +
          '• 作者（文本）\n' +
          '• 分类（文本）\n' +
          '• 标签（文本）\n' +
          '• 保存时间（日期）\n' +
          '• 评论数（数字）\n' +
          '• 附件（附件）\n' +
          '• 正文（多行文本）'
  },
  1254017: {
    msg: '字段类型不匹配',
    hint: '请检查字段类型是否正确：链接必须是「超链接」类型，保存时间必须是「日期」类型，评论数必须是「数字」类型'
  },
  1254018: {
    msg: '字段值格式错误',
    hint: '请检查多维表格的字段类型配置是否正确'
  },
  1254060: {
    msg: '多行文本字段格式错误',
    hint: '正文内容格式不正确，可能的原因：\n' +
          '1. 内容超过10万字符限制\n' +
          '2. 内容包含不支持的特殊字符\n' +
          '3.「正文」字段类型不是「多行文本」\n\n' +
          '请检查多维表格中「正文」字段的类型是否为「多行文本」'
  },

  // 应用状态相关
  10012: {
    msg: '应用未发布',
    hint: '请在飞书开放平台「版本管理与发布」中发布应用，企业自建应用必须发布后才能使用 API'
  },
  10013: {
    msg: '应用已停用',
    hint: '请在飞书开放平台检查应用状态，确保应用处于启用状态'
  },

  // 频率限制
  99991400: {
    msg: 'API 调用频率超限',
    hint: '请稍后再试，飞书 API 有调用频率限制'
  },

  // 网络/服务器相关
  99991401: {
    msg: '飞书服务暂时不可用',
    hint: '飞书服务器可能正在维护，请稍后再试'
  }
};

// ============================================
// Notion API 相关配置 (V4.0.1 新增)
// ============================================

// Notion API 版本
const NOTION_API_VERSION = '2022-06-28';

// Notion 错误码映射 - 提供友好的中文提示
const NOTION_ERROR_CODES = {
  400: {
    msg: '请求参数错误',
    hint: '请检查 Database 属性配置：\n\n' +
          '📌 必需属性（名称需完全匹配）：\n' +
          '• 标题（Title 类型）\n' +
          '• 链接（URL 类型）\n' +
          '• 作者（Text 类型）\n' +
          '• 分类（Select 类型）\n' +
          '• 标签（Multi-select 类型）\n' +
          '• 保存日期（Date 类型）\n' +
          '• 评论数（Number 类型）\n\n' +
          '⚠️ 属性名称区分大小写'
  },
  401: {
    msg: 'Integration Token 无效',
    hint: 'Token 错误或已过期，请在 Notion Settings → Integrations 中重新获取\n\n' +
          '📌 Token 格式：ntn_xxx 或 secret_xxx\n' +
          '⚠️ 注意：2024年9月后创建的 Token 以 ntn_ 开头'
  },
  403: {
    msg: '无权限访问该 Database',
    hint: '请在 Notion 中将 Integration 连接到 Database：\n\n' +
          '1. 打开目标 Database 页面\n' +
          '2. 点击右上角「...」菜单\n' +
          '3. 选择「Connections」→「Connect to」\n' +
          '4. 选择你创建的 Integration'
  },
  404: {
    msg: 'Database 不存在',
    hint: 'Database ID 错误，请重新从 URL 中复制：\n\n' +
          '📌 提取方法：\n' +
          '1. 打开 Database 页面\n' +
          '2. 点击「Share」→「Copy link」\n' +
          '3. 从链接中提取 32 位 ID\n\n' +
          '示例：notion.so/xxxxx?v=yyy\n' +
          'Database ID 是中间的 32 位字符'
  },
  409: {
    msg: '数据冲突',
    hint: '可能存在重复记录，请稍后重试'
  },
  429: {
    msg: '请求过于频繁',
    hint: 'Notion API 有速率限制（每秒 3 次请求），请稍后再试'
  },
  500: {
    msg: 'Notion 服务器错误',
    hint: 'Notion 服务暂时不可用，请稍后再试'
  },
  502: {
    msg: 'Notion 网关错误',
    hint: 'Notion 服务暂时不可用，请稍后再试'
  },
  503: {
    msg: 'Notion 服务不可用',
    hint: 'Notion 正在维护或过载，请稍后再试'
  }
};

// 解析 Notion 错误，返回友好提示
function parseNotionError(status, errorData, context) {
  const errorInfo = NOTION_ERROR_CODES[status];
  const apiMessage = errorData?.message || '';
  const apiCode = errorData?.code || '';

  if (errorInfo) {
    let msg = `${context}失败：${errorInfo.msg}`;
    if (apiMessage) {
      msg += `\n\n❌ Notion 返回：${apiMessage}`;
    }
    msg += `\n\n💡 解决方法：${errorInfo.hint}`;
    return msg;
  }

  // 未知错误
  return `${context}失败：HTTP ${status}\n\n❌ Notion 返回：${apiMessage || '未知错误'}\n错误码：${apiCode}`;
}

// HTTP 错误码映射
const HTTP_ERROR_HINTS = {
  400: {
    msg: '请求参数错误',
    hint: '请检查配置信息格式是否正确'
  },
  401: {
    msg: '认证失败',
    hint: 'App ID 或 App Secret 错误，请检查飞书应用凭证'
  },
  403: {
    msg: '权限被拒绝',
    hint: '请确保应用已添加 bitable:app 权限，并将应用添加为多维表格协作者'
  },
  404: {
    msg: '多维表格或数据表不存在',
    hint: '请仔细检查 app_token 和 table_id：\n\n' +
          '📌 app_token（多维表格 token）：\n' +
          '   • 从 URL 中「/base/」后面到「?」之前的部分\n' +
          '   • 示例：VwGhbxxxxxxxxxxxxx\n' +
          '   • 这是整个多维表格文档的标识\n\n' +
          '📌 table_id（数据表 ID）：\n' +
          '   • 从 URL 中「?table=」后面的部分\n' +
          '   • 示例：tblyyyyyyyyyyy（以 tbl 开头）\n' +
          '   • 这是你要保存数据的那个具体数据表的 ID\n\n' +
          '⚠️ 常见错误：\n' +
          '   • 复制了整个 URL 而不是提取对应部分\n' +
          '   • app_token 和 table_id 复制反了\n' +
          '   • 一个多维表格有多个数据表，选错了表\n' +
          '   • 使用了 Lark 国际版但没有在设置中切换'
  },
  429: {
    msg: 'API 调用过于频繁',
    hint: '请稍后再试'
  },
  500: {
    msg: '飞书服务器错误',
    hint: '飞书服务器内部错误，请稍后再试'
  },
  502: {
    msg: '网关错误',
    hint: '飞书服务暂时不可用，请稍后再试'
  },
  503: {
    msg: '服务不可用',
    hint: '飞书服务正在维护，请稍后再试'
  }
};

// 解析飞书错误，返回友好提示
function parseFeishuError(code, originalMsg, context) {
  const errorInfo = FEISHU_ERROR_CODES[code];

  if (errorInfo) {
    return `${context}失败：${errorInfo.msg}\n\n💡 解决方法：${errorInfo.hint}`;
  }

  // 未知错误码，返回原始信息
  return `${context}失败：${originalMsg}\n（错误码: ${code}）`;
}

// 解析 HTTP 错误，返回友好提示
function parseHttpError(status, context, responseText) {
  const errorInfo = HTTP_ERROR_HINTS[status];

  if (errorInfo) {
    return `${context}失败：${errorInfo.msg}\n\n💡 可能原因：${errorInfo.hint}`;
  }

  // 未知 HTTP 错误
  return `${context}失败：HTTP ${status}\n响应内容：${responseText.substring(0, 100)}`;
}

// 安全解析 JSON 响应（增强版）
async function safeParseJson(response, context) {
  const text = await response.text();

  // 检查是否为空
  if (!text || text.trim() === '') {
    throw new Error(`${context}失败：服务器返回空响应\n\n💡 可能原因：\n• 网络连接问题\n• 飞书服务暂时不可用\n• API 地址不正确`);
  }

  // 检查 HTTP 状态
  if (!response.ok) {
    // 尝试解析 JSON 错误信息
    try {
      const errorData = JSON.parse(text);
      if (errorData.code !== undefined) {
        throw new Error(parseFeishuError(errorData.code, errorData.msg || '未知错误', context));
      }
    } catch (parseError) {
      // JSON 解析失败，使用 HTTP 错误处理
      if (parseError.message.includes('失败：')) {
        throw parseError; // 已经是格式化的错误
      }
    }

    throw new Error(parseHttpError(response.status, context, text));
  }

  // 尝试解析 JSON
  try {
    return JSON.parse(text);
  } catch (e) {
    // 如果是 HTML，提取有用信息
    if (text.includes('<!DOCTYPE') || text.includes('<html')) {
      throw new Error(`${context}失败：服务器返回了网页而不是数据\n\n💡 可能原因：\n• API 地址不正确\n• 网络代理或防火墙拦截\n• 飞书服务正在维护`);
    }
    throw new Error(`${context}失败：无法解析服务器响应\n\n响应内容：${text.substring(0, 100)}`);
  }
}

// 获取飞书 tenant_access_token
async function getFeishuToken(appId, appSecret, apiDomain = 'feishu') {
  // 先验证参数
  if (!appId || !appId.trim()) {
    throw new Error('App ID 未填写\n\n💡 请在飞书开放平台「凭证与基础信息」中复制 App ID');
  }
  if (!appSecret || !appSecret.trim()) {
    throw new Error('App Secret 未填写\n\n💡 请在飞书开放平台「凭证与基础信息」中复制 App Secret');
  }

  // App ID 格式检查
  if (!appId.startsWith('cli_')) {
    throw new Error(`App ID 格式错误：${appId.substring(0, 20)}...\n\n💡 App ID 应该以「cli_」开头，请检查是否复制正确`);
  }

  const cache = feishuTokenCache[apiDomain] || feishuTokenCache.feishu;

  // 检查缓存是否有效（提前5分钟过期）
  if (cache.token && Date.now() < cache.expireTime - 300000) {
    console.log('[Discourse Saver→飞书] 使用缓存的token');
    return cache.token;
  }

  const baseUrl = getApiBaseUrl(apiDomain);
  console.log('[Discourse Saver→飞书] 获取新的tenant_access_token，API域名:', baseUrl);

  let response;
  try {
    response = await fetch(`${baseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        app_id: appId.trim(),
        app_secret: appSecret.trim()
      })
    });
  } catch (fetchError) {
    throw new Error(`网络连接失败\n\n💡 可能原因：\n• 无法访问飞书服务器\n• 网络连接不稳定\n• 如果使用代理，请检查代理设置\n\n原始错误：${fetchError.message}`);
  }

  const data = await safeParseJson(response, '获取访问令牌');

  if (data.code !== 0) {
    throw new Error(parseFeishuError(data.code, data.msg, '获取访问令牌'));
  }

  // 缓存token（有效期2小时）
  if (!feishuTokenCache[apiDomain]) {
    feishuTokenCache[apiDomain] = {};
  }
  feishuTokenCache[apiDomain].token = data.tenant_access_token;
  feishuTokenCache[apiDomain].expireTime = Date.now() + (data.expire * 1000);

  console.log('[Discourse Saver→飞书] 获取token成功');
  return data.tenant_access_token;
}

// V3.5: 上传MD文件到飞书素材库
async function uploadMdFile(token, appToken, title, mdContent, apiDomain = 'feishu') {
  console.log('[Discourse Saver→飞书] 开始上传MD文件...');

  // 清理文件名中的非法字符
  const safeTitle = title
    .replace(/[《》<>:"/\\|?*]/g, '')
    .replace(/\s+/g, '-')
    .substring(0, 50);

  const fileName = `${safeTitle}.md`;

  // 创建 Blob
  const blob = new Blob([mdContent], { type: 'text/markdown' });

  // 构建 FormData
  // 注意：parent_type 对于多维表格附件应该是 'bitable_file'
  const formData = new FormData();
  formData.append('file', blob, fileName);
  formData.append('file_name', fileName);
  formData.append('parent_type', 'bitable_file');
  formData.append('parent_node', appToken);
  formData.append('size', blob.size.toString());

  const baseUrl = getApiBaseUrl(apiDomain);
  const response = await fetch(`${baseUrl}/open-apis/drive/v1/medias/upload_all`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`
    },
    body: formData
  });

  const data = await safeParseJson(response, '上传文件');

  if (data.code !== 0) {
    console.error('[Discourse Saver→飞书] 上传文件失败:', data);
    throw new Error(`上传文件失败: ${data.msg}`);
  }

  console.log('[Discourse Saver→飞书] MD文件上传成功: 文件名=' + fileName + ', 大小=' + blob.size + 'B, file_token=' + data.data.file_token);
  return data.data.file_token;
}

// V4.2.6: 上传HTML文件到飞书素材库
async function uploadHtmlFile(token, appToken, title, htmlContent, apiDomain = 'feishu') {
  console.log('[Discourse Saver→飞书] 开始上传HTML文件...');

  // 清理文件名中的非法字符
  const safeTitle = title
    .replace(/[《》<>:"/\\|?*]/g, '')
    .replace(/\s+/g, '-')
    .substring(0, 50);

  const fileName = `${safeTitle}.html`;

  // 创建 Blob
  const blob = new Blob([htmlContent], { type: 'text/html' });

  // 构建 FormData
  const formData = new FormData();
  formData.append('file', blob, fileName);
  formData.append('file_name', fileName);
  formData.append('parent_type', 'bitable_file');
  formData.append('parent_node', appToken);
  formData.append('size', blob.size.toString());

  const baseUrl = getApiBaseUrl(apiDomain);
  const response = await fetch(`${baseUrl}/open-apis/drive/v1/medias/upload_all`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`
    },
    body: formData
  });

  const data = await safeParseJson(response, '上传HTML文件');

  if (data.code !== 0) {
    console.error('[Discourse Saver→飞书] 上传HTML文件失败:', data);
    throw new Error(`上传HTML文件失败: ${data.msg}`);
  }

  console.log('[Discourse Saver→飞书] HTML文件上传成功: 文件名=' + fileName + ', 大小=' + blob.size + 'B, file_token=' + data.data.file_token);
  return data.data.file_token;
}

// 保存到飞书多维表格（可选MD/HTML附件）
async function saveToFeishu(config, postData) {
  const { apiDomain, appId, appSecret, appToken, tableId } = config;
  const uploadContent = asBool(config.uploadContent, true);
  const uploadContentAsCloudDoc = asBool(config.uploadContentAsCloudDoc, false);
  const uploadAttachment = asBool(config.uploadAttachment, false);
  const uploadHtmlAttachment = asBool(config.uploadHtmlAttachment, false);
  const domain = apiDomain || 'feishu';

  // V5.3.1: 详细保存日志
  console.log('[Discourse Saver→飞书] === 新建记录开始 ===');
  console.log('[Discourse Saver→飞书] 目标: 飞书多维表格 (appToken: ' + appToken + ', tableId: ' + tableId + ')');
  console.log('[Discourse Saver→飞书] 标题:', postData.title);
  console.log('[Discourse Saver→飞书] URL:', postData.url);
  console.log('[Discourse Saver→飞书] 选项: 正文=' + uploadContent + ', MD附件=' + uploadAttachment + ', HTML附件=' + uploadHtmlAttachment);
  bgLog('INFO', `[feishu] 新建参数: uploadContent=${uploadContent}, uploadContentAsCloudDoc=${uploadContentAsCloudDoc}, uploadAttachment=${uploadAttachment}, uploadHtmlAttachment=${uploadHtmlAttachment}`);

  // 验证必填参数
  validateFeishuConfig(config);

  // 获取token
  const token = await getFeishuToken(appId, appSecret, domain);
  const fieldTypeMap = await getFeishuFieldTypeMap(token, appToken, tableId, domain);
  const linkFieldType = fieldTypeMap['链接'];
  const authorFieldType = fieldTypeMap['作者'];
  const cloudDocFieldName = findFeishuCloudDocFieldName(fieldTypeMap);
  const cloudDocFieldType = cloudDocFieldName ? Number(fieldTypeMap[cloudDocFieldName]) : undefined;
  const linkFieldValue = buildFeishuLinkFieldValue(postData, linkFieldType);
  const authorFieldValue = buildFeishuAuthorFieldValue(postData, authorFieldType);
  const linkFieldFormat = getFieldValueFormat(linkFieldValue);
  console.log('[Discourse Saver→飞书] 链接字段类型:', linkFieldType, '链接值预览:', String(linkFieldValue).slice(0, 120));
  console.log('[Discourse Saver→飞书] 作者字段类型:', authorFieldType, '作者值预览:', String(authorFieldValue).slice(0, 120));
  console.log('[Discourse Saver→飞书] 云文档选项:', uploadContentAsCloudDoc, '云文档字段:', cloudDocFieldName || '(未命中)', '字段类型:', cloudDocFieldType);
  bgLog('INFO', `[feishu] 云文档配置: enabled=${uploadContentAsCloudDoc}, field=${cloudDocFieldName || 'none'}, type=${cloudDocFieldType ?? 'n/a'}`);
  bgLog('INFO', `[feishu] 新建记录: 标题=${(postData.title || '').slice(0, 50)}, 链接字段类型=${linkFieldType}, linkFieldFormat=${linkFieldFormat}, url=${normalizeFeishuUrl(postData?.url || '')}`);

  // 构建记录数据
  // V4.3.7: 新增分类和标签字段
  const fields = {
    '标题': sanitizeForFeishuValue(postData.title || '', 500),
    '链接': linkFieldValue,
    '分类': sanitizeForFeishuValue(postData.category || '', 200),
    '标签': sanitizeForFeishuValue(postData.tags && postData.tags.length > 0 ? postData.tags.join(', ') : '', 500),
    '保存时间': Date.now(),
    '评论数': postData.commentCount || 0
  };
  if (authorFieldValue !== null && authorFieldValue !== undefined && authorFieldValue !== '') {
    fields['作者'] = authorFieldValue;
  }

  // 可选：正文导入飞书云文档，并回写「云文档链接」
  let cloudDocUrlForRetry = '';
  if (uploadContentAsCloudDoc && uploadContent) {
    try {
      const cloudDoc = await createFeishuCloudDoc(token, postData.title, postData.content, domain);
      const cloudDocUrl = normalizeFeishuUrl(cloudDoc.url);
      if (cloudDocUrl) {
        cloudDocUrlForRetry = cloudDocUrl;
        if (cloudDocFieldName && cloudDocFieldType === 15) {
          fields[cloudDocFieldName] = { link: cloudDocUrl, text: postData.title || '云文档' };
          bgLog('INFO', `[feishu] 云文档链接已写入字段: ${cloudDocFieldName}(超链接)`);
        } else if (cloudDocFieldName && cloudDocFieldType === 1) {
          fields[cloudDocFieldName] = cloudDocUrl;
          bgLog('INFO', `[feishu] 云文档链接已写入字段: ${cloudDocFieldName}(文本)`);
        } else {
          // 无该字段：追加到正文顶部
          const prefix = `云文档链接: ${(postData.title || '云文档').trim()} - ${cloudDocUrl}\n\n`;
          postData.content = prefix + (postData.content || '');
          bgLog('WARN', '[feishu] 未找到可写入的云文档链接字段，已回退追加到正文顶部');
        }
        bgLog('INFO', `[feishu] 云文档创建成功: ${cloudDocUrl}`);
      }
    } catch (e) {
      bgLog('WARN', `[feishu] 云文档创建失败，已回退仅保存正文: ${e.message}`);
    }
  } else {
    bgLog('INFO', `[feishu] 云文档流程未启用: uploadContentAsCloudDoc=${uploadContentAsCloudDoc}, uploadContent=${uploadContent}`);
  }

  // V4.2.6: 收集所有附件
  const attachments = [];
  const uploadErrors = [];  // V5.3.1: 收集上传错误，不再静默吞掉

  // 根据配置决定是否上传MD附件
  if (uploadAttachment) {
    // 上传MD文件
    try {
      const mdFileToken = await uploadMdFile(token, appToken, postData.title, postData.content, domain);
      attachments.push({ file_token: mdFileToken });
      console.log('[Discourse Saver→飞书] MD附件上传成功');
    } catch (uploadError) {
      console.warn('[Discourse Saver→飞书] MD文件上传失败:', uploadError.message);
      uploadErrors.push('MD附件: ' + uploadError.message);
    }
  }

  // V4.2.6: 根据配置决定是否上传HTML附件
  if (uploadHtmlAttachment) {
    if (postData.htmlContent) {
      try {
        const htmlFileToken = await uploadHtmlFile(token, appToken, postData.title, postData.htmlContent, domain);
        attachments.push({ file_token: htmlFileToken });
        console.log('[Discourse Saver→飞书] HTML附件上传成功');
      } catch (uploadError) {
        console.warn('[Discourse Saver→飞书] HTML文件上传失败:', uploadError.message);
        uploadErrors.push('HTML附件: ' + uploadError.message);
      }
    } else {
      console.warn('[Discourse Saver→飞书] HTML内容为空，跳过HTML附件上传');
      uploadErrors.push('HTML附件: 内容生成失败（marked.js可能未加载）');
    }
  }

  // 设置附件字段或正文
  if (attachments.length > 0) {
    fields['附件'] = attachments;
  }

  // V5.3.1: 根据用户设置决定是否上传正文（默认true，向后兼容）
  if (uploadContent) {
    const sanitizedContent = sanitizeFeishuTextContent(postData.content);
    console.log('[Discourse Saver→飞书] 正文内容长度:', sanitizedContent.length);
    fields['正文'] = sanitizedContent;
  } else {
    console.log('[Discourse Saver→飞书] 用户未勾选上传正文，跳过');
  }

  const record = { fields };

  // 调试：打印请求体信息
  console.log('[Discourse Saver→飞书] 请求字段:', Object.keys(fields));
  if (fields['正文']) {
    const contentPreview = fields['正文'].substring(0, 200);
    console.log('[Discourse Saver→飞书] 正文预览:', contentPreview);
    // 检查是否包含图片
    const imageCount = (fields['正文'].match(/!\[.*?\]\(.*?\)/g) || []).length;
    console.log('[Discourse Saver→飞书] 图片数量:', imageCount);
  }

  // 调用飞书API新增记录
  const baseUrl = getApiBaseUrl(domain);
  const apiUrl = `${baseUrl}/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records`;

  async function submitCreate(currentRecord) {
    let response;
    try {
      const requestBody = JSON.stringify(currentRecord);
      console.log('[Discourse Saver→飞书] 请求体大小:', requestBody.length, '字节');
      response = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: requestBody
      });
    } catch (fetchError) {
      throw new Error(`网络连接失败\n\n💡 请检查网络连接后重试\n\n原始错误：${fetchError.message}`);
    }
    return await safeParseJson(response, '保存记录');
  }

  let data = await submitCreate(record);
  if (data.code === 1254068) {
    const linkCandidates = buildFeishuUrlValueCandidates(postData.url, postData.title);
    const authorCandidates = (authorFieldType === 15)
      ? buildFeishuUrlValueCandidates(postData.authorUrl || postData.url, postData.author || '')
      : [fields['作者']];
    const cloudDocCandidates = (cloudDocFieldName && cloudDocFieldType === 15 && cloudDocUrlForRetry)
      ? buildFeishuUrlValueCandidates(cloudDocUrlForRetry, postData.title || '云文档')
      : [NO_CHANGE];

    bgLog('WARN', `[feishu] 命中 URLFieldConvFail，启动兼容重试: linkCandidates=${linkCandidates.length}, authorCandidates=${authorCandidates.length}, cloudDocCandidates=${cloudDocCandidates.length}`);
    let fixed = false;
    for (const linkV of linkCandidates) {
      for (const authorV of authorCandidates) {
        for (const cloudDocV of cloudDocCandidates) {
          const nextFields = { ...fields, '链接': linkV, '作者': authorV };
          // 仅当有明确可用值时才覆盖云文档字段，避免把已有值清空
          if (cloudDocFieldName && cloudDocV !== NO_CHANGE && cloudDocV !== undefined && cloudDocV !== null && cloudDocV !== '') {
            nextFields[cloudDocFieldName] = cloudDocV;
          }
          const retryRecord = { fields: nextFields };
          const retryData = await submitCreate(retryRecord);
          if (retryData.code === 0) {
            data = retryData;
            fixed = true;
            bgLog('INFO', `[feishu] URLFieldConvFail 已通过兼容格式重试修复, linkFieldFormat=${getFieldValueFormat(linkV)}, authorFieldFormat=${getFieldValueFormat(authorV)}, cloudDocFieldFormat=${cloudDocV === NO_CHANGE ? 'no_change' : getFieldValueFormat(cloudDocV)}`);
            break;
          }
        }
        if (fixed) break;
      }
      if (fixed) break;
    }
  }

  if (data.code !== 0) {
    console.error('[Discourse Saver→飞书] API返回错误:', data);
    bgLog('ERROR', `[feishu] 新建记录失败: code=${data.code}, msg=${data.msg}`);
    throw new Error(parseFeishuError(data.code, data.msg, '保存记录'));
  }

  console.log('[Discourse Saver→飞书] 保存成功，record_id:', data.data.record.record_id);
  bgLog('INFO', `[feishu] 新建记录成功: record_id=${data.data.record.record_id}`);

  // V5.3.1: 返回上传错误信息（如果有），让前端能提示用户
  const result = data.data.record;
  if (uploadErrors.length > 0) {
    result._uploadWarnings = uploadErrors;
  }
  return result;
}

// 验证飞书配置参数
function validateFeishuConfig(config) {
  const { appId, appSecret, appToken, tableId, apiDomain } = config;

  // 检查 App ID
  if (!appId || !appId.trim()) {
    throw new Error('App ID 未配置\n\n💡 请在插件设置中填写飞书应用的 App ID');
  }
  if (!appId.startsWith('cli_')) {
    throw new Error(`App ID 格式错误\n\n💡 App ID 应该以「cli_」开头\n当前值：${appId.substring(0, 20)}...`);
  }

  // 检查 App Secret
  if (!appSecret || !appSecret.trim()) {
    throw new Error('App Secret 未配置\n\n💡 请在插件设置中填写飞书应用的 App Secret');
  }
  if (appSecret.length < 20) {
    throw new Error('App Secret 格式错误\n\n💡 App Secret 太短，请检查是否完整复制');
  }

  // 检查 app_token（多维表格 token）
  if (!appToken || !appToken.trim()) {
    throw new Error('app_token（多维表格 token）未配置\n\n' +
                    '💡 app_token 是指【整个多维表格文档】的标识\n\n' +
                    '提取方法：从多维表格 URL 中复制\n' +
                    '示例 URL：https://feishu.cn/base/【这里是 app_token】?table=xxx\n\n' +
                    '⚠️ 注意：\n' +
                    '• 这是整个多维表格文档的 token\n' +
                    '• 不是单个数据表的 ID');
  }
  // app_token 通常是一串字母数字
  if (appToken.includes('/') || appToken.includes('?') || appToken.includes('&')) {
    throw new Error(`app_token 格式错误\n\n` +
                    `💡 app_token 不应包含「/」「?」「&」等字符\n` +
                    `当前值：${appToken.substring(0, 30)}...\n\n` +
                    `正确提取方法：\n` +
                    `从 URL「/base/」后面到「?」之前的部分\n\n` +
                    `示例：\n` +
                    `URL: https://feishu.cn/base/VwGhbxxxxx?table=tblyyy\n` +
                    `app_token 是: VwGhbxxxxx`);
  }

  // 检查 table_id（数据表 ID）
  if (!tableId || !tableId.trim()) {
    throw new Error('table_id（数据表 ID）未配置\n\n' +
                    '💡 table_id 是指多维表格中【当前数据表】的标识\n\n' +
                    '提取方法：从多维表格 URL 中复制\n' +
                    '示例 URL：https://feishu.cn/base/xxx?table=【这里是 table_id】\n\n' +
                    '⚠️ 注意：\n' +
                    '• 这是你要保存数据的那个具体数据表的 ID\n' +
                    '• 一个多维表格可以有多个数据表，确保选择正确的表\n' +
                    '• 数据表 ID 以「tbl」开头');
  }
  if (!tableId.startsWith('tbl')) {
    throw new Error(`table_id 格式错误\n\n` +
                    `💡 table_id 应该以「tbl」开头\n` +
                    `当前值：${tableId.substring(0, 20)}...\n\n` +
                    `正确提取方法：\n` +
                    `从 URL「?table=」后面的部分\n\n` +
                    `示例：\n` +
                    `URL: https://feishu.cn/base/VwGhbxxxxx?table=tblyyyyyyy\n` +
                    `table_id 是: tblyyyyyyy\n\n` +
                    `⚠️ 注意：确保复制的是当前要使用的数据表 ID，而不是其他数据表`);
  }

  // 检查 API 版本选择
  if (apiDomain && !['feishu', 'lark'].includes(apiDomain)) {
    throw new Error(`API 版本选择错误\n\n💡 请选择「飞书国内版」或「Lark 国际版」`);
  }

  return true;
}

// 检查飞书记录是否存在（通过标题搜索）
// V3.5.5: 修复搜索逻辑 - 飞书超链接字段的contains搜索的是显示文本，不是URL
// 改为按标题搜索，然后精确比对URL
async function findFeishuRecord(config, url, title) {
  const { apiDomain, appId, appSecret, appToken, tableId } = config;
  const domain = apiDomain || 'feishu';

  const token = await getFeishuToken(appId, appSecret, domain);

  // 使用筛选条件查找
  const baseUrl = getApiBaseUrl(domain);
  const apiUrl = `${baseUrl}/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records/search`;

  // V3.5.5: 改为按标题搜索（因为超链接字段的contains搜索的是text，不是link）
  // 提取基础标题（去掉楼层后缀如 " [2楼]"）
  const baseTitle = title.replace(/\s*\[\d+楼\]$/, '');

  console.log('[Discourse Saver→飞书] 搜索标题:', baseTitle);

  const response = await fetch(apiUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`
    },
    body: JSON.stringify({
      filter: {
        conjunction: 'and',
        conditions: [
          {
            field_name: '标题',
            operator: 'contains',
            value: [baseTitle]
          }
        ]
      },
      page_size: 20
    })
  });

  let data;
  try {
    data = await safeParseJson(response, '搜索记录');
  } catch (e) {
    // V5.3.1: 搜索失败时抛出而非静默返回null，避免外层误判为"未找到"而创建重复记录
    console.error('[Discourse Saver→飞书] 搜索记录解析失败:', e.message);
    throw new Error(`飞书搜索记录失败: ${e.message}（可能导致重复记录，请检查后重试）`);
  }

  if (data.code !== 0) {
    // V5.3.1: 搜索API失败时抛出，避免静默创建重复记录
    console.error('[Discourse Saver→飞书] 搜索记录API失败:', data.msg);
    throw new Error(`飞书搜索失败(code:${data.code}): ${data.msg}（请检查权限或稍后重试）`);
  }

  // V3.5.5: 在结果中精确匹配 URL，确保找到正确的记录
  if (data.data.total > 0 && data.data.items) {
    console.log('[Discourse Saver→飞书] 找到', data.data.items.length, '条可能匹配的记录');

    for (const item of data.data.items) {
      const recordLink = item.fields?.['链接'];
      // 超链接字段可能是字符串、对象，或数组
      let recordUrl = '';
      if (typeof recordLink === 'string') {
        recordUrl = recordLink;
      } else if (recordLink && typeof recordLink === 'object') {
        if (Array.isArray(recordLink)) {
          const first = recordLink[0];
          if (typeof first === 'string') recordUrl = first;
          else if (first && typeof first === 'object') recordUrl = first.link || first.url || '';
        } else {
          recordUrl = recordLink.link || recordLink.url || '';
        }
      }

      console.log('[Discourse Saver→飞书] 比对URL:', recordUrl, 'vs', url);

      if (recordUrl === url) {
        console.log('[Discourse Saver→飞书] 找到精确匹配的记录:', item.record_id);
        return item;
      }
    }
    console.log('[Discourse Saver→飞书] 未找到精确匹配的URL，将新建记录');
  }

  return null;
}

// 更新飞书记录（可选MD/HTML附件）
async function updateFeishuRecord(config, recordId, postData) {
  const { apiDomain, appId, appSecret, appToken, tableId } = config;
  const uploadContent = asBool(config.uploadContent, true);
  const uploadContentAsCloudDoc = asBool(config.uploadContentAsCloudDoc, false);
  const uploadAttachment = asBool(config.uploadAttachment, false);
  const uploadHtmlAttachment = asBool(config.uploadHtmlAttachment, false);
  const domain = apiDomain || 'feishu';

  const token = await getFeishuToken(appId, appSecret, domain);
  const fieldTypeMap = await getFeishuFieldTypeMap(token, appToken, tableId, domain);
  const linkFieldType = fieldTypeMap['链接'];
  const authorFieldType = fieldTypeMap['作者'];
  const cloudDocFieldName = findFeishuCloudDocFieldName(fieldTypeMap);
  const cloudDocFieldType = cloudDocFieldName ? Number(fieldTypeMap[cloudDocFieldName]) : undefined;
  const linkFieldValue = buildFeishuLinkFieldValue(postData, linkFieldType);
  const authorFieldValue = buildFeishuAuthorFieldValue(postData, authorFieldType);
  const linkFieldFormat = getFieldValueFormat(linkFieldValue);
  console.log('[Discourse Saver→飞书] 更新记录-链接字段类型:', linkFieldType, '链接值预览:', String(linkFieldValue).slice(0, 120));
  console.log('[Discourse Saver→飞书] 更新记录-作者字段类型:', authorFieldType, '作者值预览:', String(authorFieldValue).slice(0, 120));
  console.log('[Discourse Saver→飞书] 更新记录-云文档选项:', uploadContentAsCloudDoc, '云文档字段:', cloudDocFieldName || '(未命中)', '字段类型:', cloudDocFieldType);
  bgLog('INFO', `[feishu] 更新参数: record_id=${recordId}, uploadContent=${uploadContent}, uploadContentAsCloudDoc=${uploadContentAsCloudDoc}, uploadAttachment=${uploadAttachment}, uploadHtmlAttachment=${uploadHtmlAttachment}`);
  bgLog('INFO', `[feishu] 更新云文档配置: enabled=${uploadContentAsCloudDoc}, field=${cloudDocFieldName || 'none'}, type=${cloudDocFieldType ?? 'n/a'}`);
  bgLog('INFO', `[feishu] 更新记录: record_id=${recordId}, 链接字段类型=${linkFieldType}, linkFieldFormat=${linkFieldFormat}, url=${normalizeFeishuUrl(postData?.url || '')}`);

  // 构建记录数据
  // V4.3.7: 新增分类和标签字段
  const fields = {
    '标题': sanitizeForFeishuValue(postData.title || '', 500),
    '链接': linkFieldValue,
    '分类': sanitizeForFeishuValue(postData.category || '', 200),
    '标签': sanitizeForFeishuValue(postData.tags && postData.tags.length > 0 ? postData.tags.join(', ') : '', 500),
    '保存时间': Date.now(),
    '评论数': postData.commentCount || 0
  };
  if (authorFieldValue !== null && authorFieldValue !== undefined && authorFieldValue !== '') {
    fields['作者'] = authorFieldValue;
  }

  let cloudDocUrlForRetry = '';
  if (uploadContentAsCloudDoc && uploadContent) {
    try {
      const cloudDoc = await createFeishuCloudDoc(token, postData.title, postData.content, domain);
      const cloudDocUrl = normalizeFeishuUrl(cloudDoc.url);
      if (cloudDocUrl) {
        cloudDocUrlForRetry = cloudDocUrl;
        if (cloudDocFieldName && cloudDocFieldType === 15) {
          fields[cloudDocFieldName] = { link: cloudDocUrl, text: postData.title || '云文档' };
          bgLog('INFO', `[feishu] 更新记录-云文档链接已写入字段: ${cloudDocFieldName}(超链接)`);
        } else if (cloudDocFieldName && cloudDocFieldType === 1) {
          fields[cloudDocFieldName] = cloudDocUrl;
          bgLog('INFO', `[feishu] 更新记录-云文档链接已写入字段: ${cloudDocFieldName}(文本)`);
        } else {
          const prefix = `云文档链接: ${(postData.title || '云文档').trim()} - ${cloudDocUrl}\n\n`;
          postData.content = prefix + (postData.content || '');
          bgLog('WARN', '[feishu] 更新记录-未找到可写入的云文档链接字段，已回退追加到正文顶部');
        }
        bgLog('INFO', `[feishu] 更新记录-云文档创建成功: ${cloudDocUrl}`);
      }
    } catch (e) {
      bgLog('WARN', `[feishu] 更新记录-云文档创建失败，已回退仅保存正文: ${e.message}`);
    }
  } else {
    bgLog('INFO', `[feishu] 更新记录-云文档流程未启用: uploadContentAsCloudDoc=${uploadContentAsCloudDoc}, uploadContent=${uploadContent}`);
  }

  // V4.2.6: 收集所有附件
  const attachments = [];
  const uploadErrors = [];  // V5.3.1: 收集上传错误

  // 根据配置决定是否上传MD附件
  if (uploadAttachment) {
    try {
      const mdFileToken = await uploadMdFile(token, appToken, postData.title, postData.content, domain);
      attachments.push({ file_token: mdFileToken });
      console.log('[Discourse Saver→飞书] MD附件更新成功');
    } catch (uploadError) {
      console.warn('[Discourse Saver→飞书] MD文件上传失败:', uploadError.message);
      uploadErrors.push('MD附件: ' + uploadError.message);
    }
  }

  // V4.2.6: 根据配置决定是否上传HTML附件
  if (uploadHtmlAttachment) {
    if (postData.htmlContent) {
      try {
        const htmlFileToken = await uploadHtmlFile(token, appToken, postData.title, postData.htmlContent, domain);
        attachments.push({ file_token: htmlFileToken });
        console.log('[Discourse Saver→飞书] HTML附件更新成功');
      } catch (uploadError) {
        console.warn('[Discourse Saver→飞书] HTML文件上传失败:', uploadError.message);
        uploadErrors.push('HTML附件: ' + uploadError.message);
      }
    } else {
      console.warn('[Discourse Saver→飞书] HTML内容为空，跳过HTML附件上传');
      uploadErrors.push('HTML附件: 内容生成失败（marked.js可能未加载）');
    }
  }

  // 设置附件字段或正文
  if (attachments.length > 0) {
    fields['附件'] = attachments;
  }

  // V5.3.1: 根据用户设置决定是否上传正文
  if (uploadContent) {
    const sanitizedContent = sanitizeFeishuTextContent(postData.content);
    console.log('[Discourse Saver→飞书] 更新正文内容长度:', sanitizedContent.length);
    fields['正文'] = sanitizedContent;
  } else {
    console.log('[Discourse Saver→飞书] 用户未勾选上传正文，跳过');
  }

  const record = { fields };

  const baseUrl = getApiBaseUrl(domain);
  const apiUrl = `${baseUrl}/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records/${recordId}`;

  async function submitUpdate(currentRecord) {
    let response;
    try {
      response = await fetch(apiUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify(currentRecord)
      });
    } catch (fetchError) {
      throw new Error(`网络连接失败\n\n💡 请检查网络连接后重试\n\n原始错误：${fetchError.message}`);
    }
    return await safeParseJson(response, '更新记录');
  }

  let data = await submitUpdate(record);
  if (data.code === 1254068) {
    const linkCandidates = buildFeishuUrlValueCandidates(postData.url, postData.title);
    const authorCandidates = (authorFieldType === 15)
      ? buildFeishuUrlValueCandidates(postData.authorUrl || postData.url, postData.author || '')
      : [fields['作者']];
    const cloudDocCandidates = (cloudDocFieldName && cloudDocFieldType === 15 && cloudDocUrlForRetry)
      ? buildFeishuUrlValueCandidates(cloudDocUrlForRetry, postData.title || '云文档')
      : [NO_CHANGE];
    bgLog('WARN', `[feishu] 更新命中 URLFieldConvFail，启动兼容重试: linkCandidates=${linkCandidates.length}, authorCandidates=${authorCandidates.length}, cloudDocCandidates=${cloudDocCandidates.length}`);
    let fixed = false;
    for (const linkV of linkCandidates) {
      for (const authorV of authorCandidates) {
        for (const cloudDocV of cloudDocCandidates) {
          const nextFields = { ...fields, '链接': linkV, '作者': authorV };
          // 仅当有明确可用值时才覆盖云文档字段，避免把已有值清空
          if (cloudDocFieldName && cloudDocV !== NO_CHANGE && cloudDocV !== undefined && cloudDocV !== null && cloudDocV !== '') {
            nextFields[cloudDocFieldName] = cloudDocV;
          }
          const retryRecord = { fields: nextFields };
          const retryData = await submitUpdate(retryRecord);
          if (retryData.code === 0) {
            data = retryData;
            fixed = true;
            bgLog('INFO', `[feishu] 更新 URLFieldConvFail 已通过兼容格式重试修复, linkFieldFormat=${getFieldValueFormat(linkV)}, authorFieldFormat=${getFieldValueFormat(authorV)}, cloudDocFieldFormat=${cloudDocV === NO_CHANGE ? 'no_change' : getFieldValueFormat(cloudDocV)}`);
            break;
          }
        }
        if (fixed) break;
      }
      if (fixed) break;
    }
  }

  if (data.code !== 0) {
    bgLog('ERROR', `[feishu] 更新记录失败: code=${data.code}, msg=${data.msg}`);
    throw new Error(parseFeishuError(data.code, data.msg, '更新记录'));
  }

  console.log('[Discourse Saver→飞书] 更新成功');
  bgLog('INFO', `[feishu] 更新记录成功: record_id=${recordId}`);

  // V5.3.1: 返回上传错误信息
  const result = data.data.record;
  if (uploadErrors.length > 0) {
    result._uploadWarnings = uploadErrors;
  }
  return result;
}

// ============================================
// Notion API 功能函数 (V4.0.1 新增)
// ============================================

// 验证 Notion 配置
function validateNotionConfig(config) {
  const errors = [];

  // 检查 Token
  if (!config.notionToken || !config.notionToken.trim()) {
    errors.push('Integration Token 不能为空');
  } else if (!config.notionToken.trim().startsWith('secret_') && !config.notionToken.trim().startsWith('ntn_')) {
    errors.push('Integration Token 格式错误（应以 secret_ 或 ntn_ 开头）');
  } else if (config.notionToken.trim().length < 20) {
    errors.push('Integration Token 长度不正确');
  }

  // 检查 Database ID
  if (!config.notionDatabaseId || !config.notionDatabaseId.trim()) {
    errors.push('Database ID 不能为空');
  } else {
    // 移除可能的连字符，验证是否为 32 位 hex
    const cleanId = config.notionDatabaseId.replace(/-/g, '').trim();
    if (!/^[a-f0-9]{32}$/i.test(cleanId)) {
      errors.push('Database ID 格式错误（应为 32 位十六进制字符，可含连字符）');
    }
  }

  // 检查必填属性映射
  const requiredProps = [
    { key: 'notionPropTitle', name: '标题属性名' },
    { key: 'notionPropUrl', name: '链接属性名' }
  ];

  for (const prop of requiredProps) {
    if (!config[prop.key] || !config[prop.key].trim()) {
      errors.push(`${prop.name} 不能为空`);
    }
  }

  return {
    valid: errors.length === 0,
    errors
  };
}

// 格式化 Database ID（移除连字符）
function formatNotionDatabaseId(id) {
  return id.replace(/-/g, '').trim();
}

// V4.2.3: 搜索 Notion 现有记录（通过 URL 查找）
// V4.2.3: 规范化 URL（移除末尾斜杠、统一协议等）
function normalizeUrl(url) {
  if (!url) return url;
  let normalized = url.trim();
  // 移除末尾斜杠
  normalized = normalized.replace(/\/+$/, '');
  // 移除常见的追踪参数
  try {
    const urlObj = new URL(normalized);
    // 移除一些常见的追踪参数，但保留重要的参数
    const paramsToRemove = ['utm_source', 'utm_medium', 'utm_campaign', 'ref', 'source'];
    paramsToRemove.forEach(param => urlObj.searchParams.delete(param));
    // 如果没有其他参数了，移除问号
    normalized = urlObj.toString();
  } catch (e) {
    // URL 解析失败，返回原始值
  }
  return normalized;
}

async function searchNotionRecord(token, databaseId, url, urlPropName) {
  const normalizedUrl = normalizeUrl(url);
  console.log('[Discourse Saver→Notion] 搜索现有记录，URL:', normalizedUrl);

  try {
    // 先尝试精确匹配
    let response = await fetch(`https://api.notion.com/v1/databases/${databaseId}/query`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Notion-Version': NOTION_API_VERSION,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        filter: {
          property: urlPropName,
          url: {
            equals: normalizedUrl
          }
        },
        page_size: 1
      })
    });

    if (response.ok) {
      const data = await response.json();
      if (data.results && data.results.length > 0) {
        console.log('[Discourse Saver→Notion] 找到现有记录（精确匹配）:', data.results[0].id);
        return data.results[0];
      }
    }

    // 如果精确匹配失败，尝试带末尾斜杠的 URL
    const urlWithSlash = normalizedUrl + '/';
    response = await fetch(`https://api.notion.com/v1/databases/${databaseId}/query`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Notion-Version': NOTION_API_VERSION,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        filter: {
          property: urlPropName,
          url: {
            equals: urlWithSlash
          }
        },
        page_size: 1
      })
    });

    if (response.ok) {
      const data = await response.json();
      if (data.results && data.results.length > 0) {
        console.log('[Discourse Saver→Notion] 找到现有记录（带斜杠）:', data.results[0].id);
        return data.results[0];
      }
    }

    // 如果原始 URL 有查询参数，也尝试不带参数的版本
    if (url.includes('?')) {
      const urlWithoutParams = url.split('?')[0].replace(/\/+$/, '');
      response = await fetch(`https://api.notion.com/v1/databases/${databaseId}/query`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Notion-Version': NOTION_API_VERSION,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          filter: {
            property: urlPropName,
            url: {
              contains: urlWithoutParams
            }
          },
          page_size: 5
        })
      });

      if (response.ok) {
        const data = await response.json();
        // 找到包含该 URL 的记录，返回第一个
        if (data.results && data.results.length > 0) {
          console.log('[Discourse Saver→Notion] 找到现有记录（模糊匹配）:', data.results[0].id);
          return data.results[0];
        }
      }
    }

    console.log('[Discourse Saver→Notion] 未找到现有记录');
    return null;
  } catch (error) {
    // V5.3.1: 搜索失败时抛出而非静默返回null，避免外层误判为"未找到"而创建重复页面
    console.error('[Discourse Saver→Notion] 搜索异常:', error);
    throw new Error(`Notion 搜索记录失败: ${error.message}（可能导致重复页面，请检查后重试）`);
  }
}

// V4.2.3: 删除 Notion 页面的所有子块（支持分页）
async function deleteNotionPageChildren(token, pageId) {
  let totalDeleted = 0;
  let hasMore = true;
  let startCursor = undefined;

  try {
    while (hasMore) {
      // 获取子块（分页）
      let url = `https://api.notion.com/v1/blocks/${pageId}/children?page_size=100`;
      if (startCursor) {
        url += `&start_cursor=${startCursor}`;
      }

      const response = await fetch(url, {
        cache: 'no-store',  // V5.3.1: 获取最新子块列表
        headers: {
          'Authorization': `Bearer ${token}`,
          'Notion-Version': NOTION_API_VERSION
        }
      });

      if (!response.ok) {
        console.warn('[Discourse Saver→Notion] 获取子块失败:', response.status);
        break;
      }

      const data = await response.json();
      const blocks = data.results || [];
      hasMore = data.has_more;
      startCursor = data.next_cursor;

      // 逐个删除
      for (const block of blocks) {
        try {
          await fetch(`https://api.notion.com/v1/blocks/${block.id}`, {
            method: 'DELETE',
            headers: {
              'Authorization': `Bearer ${token}`,
              'Notion-Version': NOTION_API_VERSION
            }
          });
          totalDeleted++;
        } catch (e) {
          console.warn('[Discourse Saver→Notion] 删除块失败:', e);
        }
      }

      // 防止请求过快
      if (hasMore) {
        await new Promise(r => setTimeout(r, 100));
      }
    }

    console.log(`[Discourse Saver→Notion] 已删除 ${totalDeleted} 个旧块`);
  } catch (error) {
    console.warn('[Discourse Saver→Notion] 删除子块异常:', error);
  }
}

// V4.2.5: 归档（删除）Notion 页面 - 单次 API 调用，速度快
async function archiveNotionPage(token, pageId) {
  console.log('[Discourse Saver→Notion] 归档旧页面:', pageId);

  try {
    const response = await fetch(`https://api.notion.com/v1/pages/${pageId}`, {
      method: 'PATCH',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Notion-Version': NOTION_API_VERSION,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        archived: true
      })
    });

    if (!response.ok) {
      console.warn('[Discourse Saver→Notion] 归档页面失败:', response.status);
      return false;
    }

    console.log('[Discourse Saver→Notion] 旧页面已归档');
    return true;
  } catch (e) {
    console.warn('[Discourse Saver→Notion] 归档页面异常:', e);
    return false;
  }
}

// V4.2.5: 更新 Notion 页面（方案C：创建新页面，删除旧页面）
// 优点：速度快，只需要 1 次创建 + 1 次归档
async function updateNotionPage(token, pageId, pageData) {
  // 旧的更新逻辑已废弃，改为在 saveToNotion 中实现方案 C
  // 这个函数保留但不再使用逐块删除的方式
  console.log('[Discourse Saver→Notion] 准备更新页面（方案C）');
  return { id: pageId };
}

// V4.2.3: 预处理文本，处理特殊 Markdown 格式
function preprocessMarkdownText(text) {
  let processed = text;

  // 0. 不再在这里处理 Discourse 风格的 admonition 块
  // 改为在 buildNotionPageData 中作为多行块处理

  // 1. 处理图片链接 [![alt](img-url)](link-url) -> [alt](link-url)
  // 这种格式是可点击的图片，转换为普通链接
  processed = processed.replace(/\[!\[([^\]]*)\]\([^)]+\)\]\((https?:\/\/[^)]+)\)/g, '[$1]($2)');

  // 2. 处理 HTML 表格 - 提取表格内容为文本
  // 匹配整个 table 标签
  processed = processed.replace(/<table[\s\S]*?<\/table>/gi, (tableHtml) => {
    // 提取表头
    const headers = [];
    const headerMatch = tableHtml.match(/<th[^>]*>([\s\S]*?)<\/th>/gi);
    if (headerMatch) {
      headerMatch.forEach(th => {
        const content = th.replace(/<[^>]+>/g, '').trim();
        if (content) headers.push(content);
      });
    }

    // 提取表格行
    const rows = [];
    const rowMatches = tableHtml.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi);
    if (rowMatches) {
      rowMatches.forEach((tr, index) => {
        if (index === 0 && headerMatch) return; // 跳过表头行
        const cells = [];
        const cellMatches = tr.match(/<td[^>]*>([\s\S]*?)<\/td>/gi);
        if (cellMatches) {
          cellMatches.forEach(td => {
            // 保留链接格式
            let content = td.replace(/<a[^>]+href="([^"]+)"[^>]*>([^<]*)<\/a>/gi, '[$2]($1)');
            content = content.replace(/<[^>]+>/g, '').trim();
            if (content) cells.push(content);
          });
        }
        if (cells.length > 0) rows.push(cells.join(' | '));
      });
    }

    // 构建文本表格
    let result = '';
    if (headers.length > 0) {
      result += '| ' + headers.join(' | ') + ' |\n';
      result += '| ' + headers.map(() => '---').join(' | ') + ' |\n';
    }
    if (rows.length > 0) {
      result += rows.map(r => '| ' + r + ' |').join('\n');
    }
    return result || '[表格内容]';
  });

  // 3. 清理其他 HTML 标签但保留内容
  // 保留链接
  processed = processed.replace(/<a[^>]+href="([^"]+)"[^>]*>([^<]*)<\/a>/gi, '[$2]($1)');
  // 保留加粗
  processed = processed.replace(/<(strong|b)>([^<]*)<\/(strong|b)>/gi, '**$2**');
  // 保留斜体
  processed = processed.replace(/<(em|i)>([^<]*)<\/(em|i)>/gi, '*$2*');
  // 保留代码
  processed = processed.replace(/<code>([^<]*)<\/code>/gi, '`$1`');
  // 移除其他 HTML 标签
  processed = processed.replace(/<[^>]+>/g, '');

  // 4. 清理 HTML 实体
  processed = processed.replace(/&nbsp;/g, ' ');
  processed = processed.replace(/&lt;/g, '<');
  processed = processed.replace(/&gt;/g, '>');
  processed = processed.replace(/&amp;/g, '&');
  processed = processed.replace(/&quot;/g, '"');

  return processed;
}

// V4.2.3: 解析 Markdown 格式为 Notion rich_text 格式
// 支持链接 [text](url)、裸URL、加粗 **text**、斜体 *text*、行内代码 `code`
// V4.3.9: 增加裸URL支持 + 相对路径URL转换（需传入siteOrigin）
function parseMarkdownToRichText(text, siteOrigin = '') {
  // 先预处理文本
  const processedText = preprocessMarkdownText(text);
  const richTextArray = [];

  // 综合正则：匹配链接（包含相对路径）、裸URL、加粗、斜体、行内代码
  // V4.3.9: 链接正则扩展为支持相对路径 [text](/path) 和 [text](path)
  const combinedRegex = /\[([^\]]+)\]\(([^\s)]+)\)|\*\*([^*]+)\*\*|\*([^*]+)\*|`([^`]+)`|(https?:\/\/[^\s<>\[\]()]+)/g;
  let lastIndex = 0;
  let match;

  while ((match = combinedRegex.exec(processedText)) !== null) {
    // 添加匹配前的普通文本
    if (match.index > lastIndex) {
      const plainText = processedText.substring(lastIndex, match.index);
      if (plainText) {
        richTextArray.push({
          type: 'text',
          text: { content: plainText.substring(0, 2000) }
        });
      }
    }

    if (match[1] !== undefined && match[2] !== undefined) {
      // 链接: [text](url) - 支持完整URL和相对路径
      let linkUrl = match[2];
      // V4.3.9: 处理相对路径URL
      if (siteOrigin && !linkUrl.startsWith('http://') && !linkUrl.startsWith('https://')) {
        // 相对路径，需要拼接站点origin
        if (linkUrl.startsWith('/')) {
          linkUrl = siteOrigin + linkUrl;
        } else {
          linkUrl = siteOrigin + '/' + linkUrl;
        }
      }
      // 只有有效的URL才添加链接
      if (linkUrl.startsWith('http://') || linkUrl.startsWith('https://')) {
        richTextArray.push({
          type: 'text',
          text: {
            content: match[1].substring(0, 2000),
            link: { url: linkUrl }
          },
          annotations: {
            color: 'blue'  // 链接显示为蓝色
          }
        });
      } else {
        // URL无效，作为普通文本显示
        richTextArray.push({
          type: 'text',
          text: { content: match[1].substring(0, 2000) }
        });
      }
    } else if (match[3] !== undefined) {
      // 加粗: **text**
      richTextArray.push({
        type: 'text',
        text: { content: match[3].substring(0, 2000) },
        annotations: {
          bold: true
        }
      });
    } else if (match[4] !== undefined) {
      // 斜体: *text*
      richTextArray.push({
        type: 'text',
        text: { content: match[4].substring(0, 2000) },
        annotations: {
          italic: true
        }
      });
    } else if (match[5] !== undefined) {
      // 行内代码: `code`
      richTextArray.push({
        type: 'text',
        text: { content: match[5].substring(0, 2000) },
        annotations: {
          code: true
        }
      });
    } else if (match[6] !== undefined) {
      // V4.3.9: 裸URL: https://xxx
      try {
        // 清理URL末尾可能的标点符号
        let cleanUrl = match[6].replace(/[,.:;!?）)]+$/, '');
        // 提取域名作为显示文本
        const displayText = cleanUrl.replace(/^https?:\/\//, '').split('/')[0];
        richTextArray.push({
          type: 'text',
          text: {
            content: displayText.substring(0, 2000),
            link: { url: cleanUrl }
          },
          annotations: {
            color: 'blue'
          }
        });
      } catch (e) {
        // URL无效，作为普通文本
        richTextArray.push({
          type: 'text',
          text: { content: match[6].substring(0, 2000) }
        });
      }
    }

    lastIndex = match.index + match[0].length;
  }

  // 添加最后剩余的普通文本
  if (lastIndex < processedText.length) {
    const remainingText = processedText.substring(lastIndex);
    if (remainingText) {
      richTextArray.push({
        type: 'text',
        text: { content: remainingText.substring(0, 2000) }
      });
    }
  }

  // 如果没有匹配到任何格式，返回原始文本
  if (richTextArray.length === 0) {
    return [{
      type: 'text',
      text: { content: processedText.substring(0, 2000) }
    }];
  }

  return richTextArray;
}

// V4.2.3: 将常见语言名称映射到 Notion 支持的语言标识符
function mapLanguageToNotion(lang) {
  const languageMap = {
    // 常见语言
    'js': 'javascript',
    'ts': 'typescript',
    'py': 'python',
    'rb': 'ruby',
    'sh': 'bash',
    'shell': 'bash',
    'zsh': 'bash',
    'yml': 'yaml',
    'md': 'markdown',
    'htm': 'html',
    'dockerfile': 'docker',
    'objc': 'objective-c',
    'objective-c': 'objective-c',
    'cs': 'c#',
    'csharp': 'c#',
    'cpp': 'c++',
    'c++': 'c++',
    'golang': 'go',
    'rs': 'rust',
    'kt': 'kotlin',
    'vb': 'visual basic',
    'asm': 'assembly',
    'tex': 'latex',
    'text': 'plain text',
    'txt': 'plain text',
    '': 'plain text'
  };

  const normalized = (lang || '').toLowerCase().trim();

  // 如果有直接映射则使用
  if (languageMap[normalized]) {
    return languageMap[normalized];
  }

  // Notion 支持的语言列表（直接返回）
  const notionLanguages = [
    'abap', 'arduino', 'bash', 'basic', 'c', 'clojure', 'coffeescript',
    'c++', 'c#', 'css', 'dart', 'diff', 'docker', 'elixir', 'elm',
    'erlang', 'flow', 'fortran', 'f#', 'gherkin', 'glsl', 'go', 'graphql',
    'groovy', 'haskell', 'html', 'java', 'javascript', 'json', 'julia',
    'kotlin', 'latex', 'less', 'lisp', 'livescript', 'lua', 'makefile',
    'markdown', 'markup', 'matlab', 'mermaid', 'nix', 'objective-c',
    'ocaml', 'pascal', 'perl', 'php', 'plain text', 'powershell',
    'prolog', 'protobuf', 'python', 'r', 'reason', 'ruby', 'rust',
    'sass', 'scala', 'scheme', 'scss', 'shell', 'sql', 'swift',
    'typescript', 'vb.net', 'verilog', 'vhdl', 'visual basic',
    'webassembly', 'xml', 'yaml', 'java/c/c++/c#'
  ];

  if (notionLanguages.includes(normalized)) {
    return normalized;
  }

  // 默认返回 plain text
  return 'plain text';
}

// 构建 Notion Page 数据
function buildNotionPageData(postData, config) {
  const properties = {};

  // Title (标题) - Notion 的 title 类型
  if (config.notionPropTitle) {
    properties[config.notionPropTitle] = {
      title: [{
        text: { content: (postData.title || '未命名帖子').substring(0, 2000) }
      }]
    };
  }

  // URL (链接) - Notion 的 url 类型
  if (config.notionPropUrl && postData.url) {
    properties[config.notionPropUrl] = {
      url: postData.url
    };
  }

  // Author (作者) - rich_text 类型
  if (config.notionPropAuthor && postData.author) {
    properties[config.notionPropAuthor] = {
      rich_text: [{
        text: { content: postData.author.substring(0, 2000) }
      }]
    };
  }

  // Category (分类) - V4.2.4: 支持多分类，用 # 分隔
  // 支持 rich_text、select、multi_select 类型
  if (config.notionPropCategory && postData.category) {
    // 处理多分类：支持逗号、斜杠、空格分隔的输入
    const categoryInput = postData.category.toString().trim();
    // 分割并清理分类
    const categories = categoryInput
      .split(/[,，\/、\s]+/)  // 支持逗号、中文逗号、斜杠、顿号、空格分隔
      .map(c => c.trim())
      .filter(c => c.length > 0);

    if (categories.length > 0) {
      // 根据配置的属性类型选择格式
      if (config.notionCategoryType === 'multi_select') {
        // multi_select 类型：创建多个选项
        properties[config.notionPropCategory] = {
          multi_select: categories.slice(0, 10).map(c => ({ name: c.substring(0, 100) }))
        };
      } else if (config.notionCategoryType === 'select') {
        // select 类型：只取第一个分类
        properties[config.notionPropCategory] = {
          select: { name: categories[0].substring(0, 100) }
        };
      } else {
        // rich_text 类型（默认）：用 # 分隔显示所有分类
        const formattedCategories = categories.join(' # ');
        properties[config.notionPropCategory] = {
          rich_text: [{
            text: { content: formattedCategories.substring(0, 2000) }
          }]
        };
      }
    }
  }

  // V4.3.7: Tags (标签) - multi_select 类型
  // 支持多标签，使用 multi_select 属性
  if (config.notionPropTags && postData.tags && postData.tags.length > 0) {
    // 确保 tags 是数组
    const tagsArray = Array.isArray(postData.tags) ? postData.tags : [postData.tags];
    const validTags = tagsArray
      .map(t => String(t).trim())
      .filter(t => t.length > 0);

    if (validTags.length > 0) {
      // Notion multi_select 限制：最多10个选项，每个选项最多100字符
      properties[config.notionPropTags] = {
        multi_select: validTags.slice(0, 10).map(t => ({ name: t.substring(0, 100) }))
      };
    }
  }

  // Saved Date (保存日期) - date 类型
  if (config.notionPropSavedDate) {
    properties[config.notionPropSavedDate] = {
      date: {
        start: new Date().toISOString()
      }
    };
  }

  // Comment Count (评论数) - number 类型
  if (config.notionPropCommentCount && postData.commentCount !== undefined) {
    properties[config.notionPropCommentCount] = {
      number: parseInt(postData.commentCount) || 0
    };
  }

  // 构建 Page 内容 (children blocks)
  const children = [];

  // V4.3.9: 提取站点origin，用于将相对路径URL转换为完整URL
  let siteOrigin = '';
  if (postData.url) {
    try {
      const urlObj = new URL(postData.url);
      siteOrigin = urlObj.origin; // 例如 https://linux.do
    } catch (e) {
      console.log('[Discourse Saver→Notion] 无法解析URL origin:', postData.url);
    }
  }

  // 添加内容
  // V4.0.2: 改进换行处理，确保单换行也能正确显示
  // V4.2.3: 添加内容预处理（HTML表格、图片链接等）+ 代码块支持
  if (postData.content) {
    // 预处理内容：处理 HTML 表格和特殊格式
    let preprocessedContent = preprocessMarkdownText(postData.content);
    let blockCount = 0;
    const maxBlocks = 500; // V4.2.5: 增加到500块，支持更长的帖子。Notion API每次只能发100块，但saveToNotion已有分页处理

    // V4.2.3: 先提取并处理围栏代码块 ```language ... ```
    // 使用占位符替换代码块，稍后再恢复
    const codeBlocks = [];
    preprocessedContent = preprocessedContent.replace(/```(\w*)\n([\s\S]*?)```/g, (match, lang, code) => {
      const placeholder = `__CODE_BLOCK_${codeBlocks.length}__`;
      codeBlocks.push({
        language: lang || 'plain text',
        code: code.trim()
      });
      return placeholder;
    });

    // V4.2.6: 处理折叠内容 <details><summary>...</summary>...</details> 和 [details="..."]...[/details]
    const toggleBlocks = [];

    // 处理 HTML 格式: <details><summary>标题</summary>内容</details>
    preprocessedContent = preprocessedContent.replace(/<details[^>]*>\s*<summary>([^<]*)<\/summary>([\s\S]*?)<\/details>/gi, (match, title, content) => {
      const placeholder = `__TOGGLE_BLOCK_${toggleBlocks.length}__`;
      toggleBlocks.push({
        title: title.trim() || '展开',
        content: content.trim()
      });
      return placeholder;
    });

    // 处理 BBCode 格式: [details="标题"]内容[/details] 或 [details]内容[/details]
    preprocessedContent = preprocessedContent.replace(/\[details(?:="([^"]*)")?\]([\s\S]*?)\[\/details\]/gi, (match, title, content) => {
      const placeholder = `__TOGGLE_BLOCK_${toggleBlocks.length}__`;
      toggleBlocks.push({
        title: title ? title.trim() : '展开',
        content: content.trim()
      });
      return placeholder;
    });

    // V4.2.4: 改进的多行块收集和处理逻辑
    // 先收集所有行，然后按块类型分组处理
    const allLines = preprocessedContent.split('\n');

    // 辅助函数：解析 callout 类型和配置
    const getCalloutConfig = (typeLine) => {
      const admonitionTypes = ['warning', 'note', 'info', 'tip', 'important', 'caution', 'danger', 'success'];
      // 检查 Discourse 风格: > **warning**
      const discourseMatch = typeLine.match(/^>\s*\*\*(\w+)\*\*\s*$/i);
      if (discourseMatch && admonitionTypes.includes(discourseMatch[1].toLowerCase())) {
        return discourseMatch[1].toUpperCase();
      }
      // 检查 GitHub 风格: > [!WARNING]
      const githubMatch = typeLine.match(/^>\s*\[!(WARNING|NOTE|INFO|TIP|IMPORTANT|CAUTION|DANGER|SUCCESS)\]/i);
      if (githubMatch) {
        return githubMatch[1].toUpperCase();
      }
      return null;
    };

    // 辅助函数：获取 callout 配置（emoji和颜色）
    const getCalloutStyle = (type) => {
      const typeConfig = {
        'WARNING': { emoji: '⚠️', color: 'yellow_background' },
        'NOTE': { emoji: '📝', color: 'blue_background' },
        'TIP': { emoji: '💡', color: 'green_background' },
        'IMPORTANT': { emoji: '❗', color: 'red_background' },
        'CAUTION': { emoji: '⛔', color: 'orange_background' },
        'INFO': { emoji: 'ℹ️', color: 'blue_background' },
        'DANGER': { emoji: '🚨', color: 'red_background' },
        'SUCCESS': { emoji: '✅', color: 'green_background' }
      };
      return typeConfig[type] || { emoji: '💡', color: 'gray_background' };
    };

    // 辅助函数：处理多行 callout 内容
    const processCalloutLines = (lines, calloutType) => {
      const style = getCalloutStyle(calloutType);
      const contentLines = [];
      const childrenBlocks = [];

      for (let i = 0; i < lines.length; i++) {
        let lineContent = lines[i].replace(/^>\s*/, '').trim();
        // 跳过类型标识行
        if (i === 0 && (lineContent.match(/^\*\*\w+\*\*$/) || lineContent.match(/^\[!\w+\]/))) {
          continue;
        }
        if (!lineContent) continue;

        // 检查是否是列表项
        if (lineContent.startsWith('- ') || lineContent.startsWith('* ')) {
          // 如果有累积的内容，先添加为段落
          if (contentLines.length > 0) {
            childrenBlocks.push({
              object: 'block',
              type: 'paragraph',
              paragraph: {
                rich_text: parseMarkdownToRichText(contentLines.join(' '), siteOrigin)
              }
            });
            contentLines.length = 0;
          }
          // 添加列表项
          childrenBlocks.push({
            object: 'block',
            type: 'bulleted_list_item',
            bulleted_list_item: {
              rich_text: parseMarkdownToRichText(lineContent.substring(2), siteOrigin)
            }
          });
        } else if (/^\d+\.\s/.test(lineContent)) {
          // 有序列表
          if (contentLines.length > 0) {
            childrenBlocks.push({
              object: 'block',
              type: 'paragraph',
              paragraph: {
                rich_text: parseMarkdownToRichText(contentLines.join(' '), siteOrigin)
              }
            });
            contentLines.length = 0;
          }
          childrenBlocks.push({
            object: 'block',
            type: 'numbered_list_item',
            numbered_list_item: {
              rich_text: parseMarkdownToRichText(lineContent.replace(/^\d+\.\s/, ''), siteOrigin)
            }
          });
        } else {
          // 普通内容行
          contentLines.push(lineContent);
        }
      }

      // 处理剩余内容
      if (contentLines.length > 0) {
        childrenBlocks.push({
          object: 'block',
          type: 'paragraph',
          paragraph: {
            rich_text: parseMarkdownToRichText(contentLines.join(' '), siteOrigin)
          }
        });
      }

      // 创建 callout 块
      // 如果只有一个简单段落，直接放在 callout 的 rich_text 中
      // 如果有多个块或列表，使用 children
      if (childrenBlocks.length === 1 && childrenBlocks[0].type === 'paragraph') {
        return {
          object: 'block',
          type: 'callout',
          callout: {
            rich_text: childrenBlocks[0].paragraph.rich_text,
            icon: { type: 'emoji', emoji: style.emoji },
            color: style.color
          }
        };
      } else if (childrenBlocks.length > 0) {
        // Notion callout 支持 children，但需要分开处理
        // 第一段作为 callout 的主内容
        const firstContent = childrenBlocks[0].type === 'paragraph'
          ? childrenBlocks[0].paragraph.rich_text
          : [{ type: 'text', text: { content: calloutType } }];

        return {
          object: 'block',
          type: 'callout',
          callout: {
            rich_text: firstContent,
            icon: { type: 'emoji', emoji: style.emoji },
            color: style.color,
            children: childrenBlocks.slice(1)
          }
        };
      } else {
        return {
          object: 'block',
          type: 'callout',
          callout: {
            rich_text: [{ type: 'text', text: { content: calloutType } }],
            icon: { type: 'emoji', emoji: style.emoji },
            color: style.color
          }
        };
      }
    };

    // 辅助函数：处理表格行（保留markdown格式，让parseMarkdownToRichText处理链接）
    // V4.3.9: 不再剥离链接，保留完整markdown格式
    const processTableRow = (row) => {
      // 分割单元格，清理空白，但保留markdown格式（包括链接）
      const cells = row.split('|').filter(cell => cell.trim());
      const processedCells = cells.map(cell => cell.trim());
      return processedCells.join(' | ');
    };

    // 遍历所有行，收集块
    let i = 0;
    while (i < allLines.length && blockCount < maxBlocks) {
      const line = allLines[i];
      const trimmedLine = line.trim();

      // 跳过空行
      if (!trimmedLine) {
        i++;
        continue;
      }

      // 检查是否是代码块占位符
      const codeBlockMatch = trimmedLine.match(/^__CODE_BLOCK_(\d+)__$/);
      if (codeBlockMatch) {
        const codeIndex = parseInt(codeBlockMatch[1]);
        const codeData = codeBlocks[codeIndex];
        if (codeData) {
          children.push({
            object: 'block',
            type: 'code',
            code: {
              rich_text: [{
                type: 'text',
                text: { content: codeData.code.substring(0, 2000) }
              }],
              language: mapLanguageToNotion(codeData.language)
            }
          });
          blockCount++;
        }
        i++;
        continue;
      }

      // V4.2.6: 检查是否是折叠块占位符
      const toggleBlockMatch = trimmedLine.match(/^__TOGGLE_BLOCK_(\d+)__$/);
      if (toggleBlockMatch) {
        const toggleIndex = parseInt(toggleBlockMatch[1]);
        const toggleData = toggleBlocks[toggleIndex];
        if (toggleData) {
          // 解析折叠内容为子块
          const toggleChildren = [];
          const contentLines = toggleData.content.split('\n').filter(l => l.trim());

          for (const contentLine of contentLines) {
            const trimmedContent = contentLine.trim();
            if (trimmedContent) {
              toggleChildren.push({
                object: 'block',
                type: 'paragraph',
                paragraph: {
                  rich_text: parseMarkdownToRichText(trimmedContent, siteOrigin)
                }
              });
            }
          }

          children.push({
            object: 'block',
            type: 'toggle',
            toggle: {
              rich_text: [{ type: 'text', text: { content: toggleData.title } }],
              children: toggleChildren.length > 0 ? toggleChildren : [{
                object: 'block',
                type: 'paragraph',
                paragraph: { rich_text: [] }
              }]
            }
          });
          blockCount++;
        }
        i++;
        continue;
      }

      // 检查是否是多行引用块的开始（可能是callout）
      if (trimmedLine.startsWith('>')) {
        const quoteLines = [trimmedLine];
        let j = i + 1;
        // 收集所有连续的引用行
        while (j < allLines.length && allLines[j].trim().startsWith('>')) {
          quoteLines.push(allLines[j].trim());
          j++;
        }

        // 检查是否是 callout 类型
        const calloutType = getCalloutConfig(quoteLines[0]);
        if (calloutType) {
          // 创建 callout 块
          const calloutBlock = processCalloutLines(quoteLines, calloutType);
          children.push(calloutBlock);
          blockCount++;
        } else {
          // 普通引用块 - 合并所有引用内容
          const quoteContent = quoteLines
            .map(l => l.replace(/^>\s*/, '').trim())
            .filter(l => l)
            .join(' ');
          if (quoteContent) {
            children.push({
              object: 'block',
              type: 'quote',
              quote: {
                rich_text: parseMarkdownToRichText(quoteContent, siteOrigin)
              }
            });
            blockCount++;
          }
        }
        i = j;
        continue;
      }

      // 检查是否是表格行
      // V4.3.9: 转换为 Notion 原生表格
      if (/^\|.+\|$/.test(trimmedLine)) {
        const tableLines = [trimmedLine];
        let j = i + 1;
        // 收集所有连续的表格行
        while (j < allLines.length && /^\|.+\|$/.test(allLines[j].trim())) {
          tableLines.push(allLines[j].trim());
          j++;
        }

        // 过滤掉分隔行（如 |---|---|），只保留内容行
        const contentRows = tableLines.filter(line => !/^\|[\s-:|]+\|$/.test(line));

        if (contentRows.length > 0) {
          // 解析第一行确定列数
          // 使用 slice(1, -1) 去掉首尾空字符串，保留中间的空单元格
          const firstRowCells = contentRows[0].split('|').slice(1, -1);
          const tableWidth = firstRowCells.length;

          // 创建表格行
          const tableRows = contentRows.map((row, rowIndex) => {
            // 使用 slice(1, -1) 正确处理单元格，保留空单元格
            const cells = row.split('|').slice(1, -1);
            // 确保每行的单元格数量与表头一致
            const paddedCells = [...cells];
            while (paddedCells.length < tableWidth) {
              paddedCells.push('');
            }
            // 每个单元格转换为 rich_text 数组
            const cellsRichText = paddedCells.slice(0, tableWidth).map(cell => {
              const trimmedCell = cell.trim();
              // 使用 parseMarkdownToRichText 解析单元格内容（支持链接等）
              return parseMarkdownToRichText(trimmedCell, siteOrigin);
            });
            return {
              object: 'block',
              type: 'table_row',
              table_row: {
                cells: cellsRichText
              }
            };
          });

          // 创建 Notion 表格块
          children.push({
            object: 'block',
            type: 'table',
            table: {
              table_width: tableWidth,
              has_column_header: true,  // 第一行作为表头
              has_row_header: false,
              children: tableRows
            }
          });
          blockCount++;
        }

        i = j;
        continue;
      }

      // 单行处理
      // 检查是否是标题（以 # 开头）
      // V4.3.9: 标题也支持markdown链接解析
      if (trimmedLine.startsWith('# ')) {
        children.push({
          object: 'block',
          type: 'heading_1',
          heading_1: {
            rich_text: parseMarkdownToRichText(trimmedLine.substring(2), siteOrigin)
          }
        });
        blockCount++;
      } else if (trimmedLine.startsWith('## ')) {
        children.push({
          object: 'block',
          type: 'heading_2',
          heading_2: {
            rich_text: parseMarkdownToRichText(trimmedLine.substring(3), siteOrigin)
          }
        });
        blockCount++;
      } else if (trimmedLine.startsWith('### ')) {
        children.push({
          object: 'block',
          type: 'heading_3',
          heading_3: {
            rich_text: parseMarkdownToRichText(trimmedLine.substring(4), siteOrigin)
          }
        });
        blockCount++;
      } else if (trimmedLine.startsWith('- ') || trimmedLine.startsWith('* ')) {
        // V4.2.4: 支持无序列表（含链接解析）
        const listText = trimmedLine.substring(2);
        children.push({
          object: 'block',
          type: 'bulleted_list_item',
          bulleted_list_item: {
            rich_text: parseMarkdownToRichText(listText, siteOrigin)
          }
        });
        blockCount++;
      } else if (/^\d+\.\s/.test(trimmedLine)) {
        // V4.2.4: 支持有序列表（含链接解析）
        const listContent = trimmedLine.replace(/^\d+\.\s/, '');
        children.push({
          object: 'block',
          type: 'numbered_list_item',
          numbered_list_item: {
            rich_text: parseMarkdownToRichText(listContent, siteOrigin)
          }
        });
        blockCount++;
      } else if (trimmedLine === '---' || trimmedLine === '***') {
        // V4.2.4: 支持分割线
        children.push({
          object: 'block',
          type: 'divider',
          divider: {}
        });
        blockCount++;
      } else if (/^!\[.*?\]\((https?:\/\/[^)]+)\)$/.test(trimmedLine)) {
        // V4.2.4: 支持图片 ![alt](url)，包括 GitHub 图片 URL 修复
        const imgMatch = trimmedLine.match(/^!\[.*?\]\((https?:\/\/[^)]+)\)$/);
        if (imgMatch && imgMatch[1]) {
          let imgUrl = imgMatch[1];
          // 修复 GitHub 图片 URL：将 blob URL 转换为 raw URL
          if (imgUrl.includes('github.com') && imgUrl.includes('/blob/')) {
            imgUrl = imgUrl.replace('github.com', 'raw.githubusercontent.com').replace('/blob/', '/');
          }
          children.push({
            object: 'block',
            type: 'image',
            image: {
              type: 'external',
              external: {
                url: imgUrl
              }
            }
          });
          blockCount++;
        }
      } else if (/<iframe[^>]+src="([^"]+)"[^>]*>/i.test(trimmedLine)) {
        // V4.2.4: 支持 iframe 视频嵌入 (多平台)
        const iframeMatch = trimmedLine.match(/<iframe[^>]+src="([^"]+)"[^>]*>/i);
        if (iframeMatch && iframeMatch[1]) {
          const embedUrl = iframeMatch[1];
          let videoUrl = embedUrl;
          let useVideoBlock = false;

          if (embedUrl.includes('youtube.com/embed/')) {
            const videoId = embedUrl.match(/youtube\.com\/embed\/([^?&]+)/)?.[1];
            if (videoId) videoUrl = 'https://www.youtube.com/watch?v=' + videoId;
            useVideoBlock = true;
          } else if (embedUrl.includes('player.vimeo.com')) {
            const vimeoId = embedUrl.match(/vimeo\.com\/video\/(\d+)/)?.[1];
            if (vimeoId) videoUrl = 'https://vimeo.com/' + vimeoId;
            useVideoBlock = true;
          } else if (embedUrl.includes('player.bilibili.com')) {
            const bvid = embedUrl.match(/bvid=([^&]+)/)?.[1];
            if (bvid) videoUrl = 'https://www.bilibili.com/video/' + bvid;
          } else if (embedUrl.includes('player.youku.com')) {
            const youkuId = embedUrl.match(/embed\/([^?&/]+)/)?.[1];
            if (youkuId) videoUrl = 'https://v.youku.com/v_show/id_' + youkuId + '.html';
          } else if (embedUrl.includes('tiktok.com/embed/')) {
            const tiktokId = embedUrl.match(/embed\/(\d+)/)?.[1];
            if (tiktokId) videoUrl = 'https://www.tiktok.com/video/' + tiktokId;
          } else if (embedUrl.includes('v.qq.com')) {
            const qqVid = embedUrl.match(/vid=([^&]+)/)?.[1];
            if (qqVid) videoUrl = 'https://v.qq.com/x/cover/' + qqVid + '.html';
          } else if (embedUrl.includes('ixigua.com/iframe/')) {
            const xiguaId = embedUrl.match(/iframe\/(\d+)/)?.[1];
            if (xiguaId) videoUrl = 'https://www.ixigua.com/' + xiguaId;
          } else if (embedUrl.includes('facebook.com/plugins/video')) {
            const fbMatch = embedUrl.match(/href=([^&]+)/);
            if (fbMatch) videoUrl = decodeURIComponent(fbMatch[1]);
          }

          if (useVideoBlock) {
            children.push({
              object: 'block',
              type: 'video',
              video: { type: 'external', external: { url: videoUrl } }
            });
          } else {
            children.push({
              object: 'block',
              type: 'bookmark',
              bookmark: { url: videoUrl }
            });
          }
          blockCount++;
        }
      } else if (/^\[.+\]\((https?:\/\/[^)]+)\)$/.test(trimmedLine)) {
        // V4.2.4: 纯链接行智能转换（根据链接类型选择最佳块类型）
        const linkMatch = trimmedLine.match(/^\[.+\]\((https?:\/\/[^)]+)\)$/);
        if (linkMatch && linkMatch[1]) {
          const linkUrl = linkMatch[1].toLowerCase();

          if (/\.(mp4|webm|mov|avi|mkv)(\?.*)?$/i.test(linkUrl)) {
            children.push({ object: 'block', type: 'video', video: { type: 'external', external: { url: linkMatch[1] } } });
          } else if (/\.(mp3|wav|ogg|m4a|flac|aac)(\?.*)?$/i.test(linkUrl)) {
            children.push({ object: 'block', type: 'audio', audio: { type: 'external', external: { url: linkMatch[1] } } });
          } else if (/youtube\.com\/watch|youtu\.be\/|vimeo\.com\/\d+/i.test(linkUrl)) {
            children.push({ object: 'block', type: 'video', video: { type: 'external', external: { url: linkMatch[1] } } });
          } else if (/bilibili\.com\/video|b23\.tv|v\.youku\.com|youku\.com\/v_show|v\.qq\.com|weixin\.qq\.com\/sph|ixigua\.com|toutiao\.com\/video|douyin\.com|tiktok\.com/i.test(linkUrl)) {
            children.push({ object: 'block', type: 'bookmark', bookmark: { url: linkMatch[1] } });
          } else if (/drive\.google\.com|docs\.google\.com|onedrive\.live\.com|1drv\.ms|dropbox\.com|pan\.baidu\.com|aliyundrive\.com|cloud\.189\.cn|weiyun\.com/i.test(linkUrl)) {
            children.push({ object: 'block', type: 'bookmark', bookmark: { url: linkMatch[1] } });
          } else if (/\.(pdf|doc|docx|xls|xlsx|ppt|pptx|svg)(\?.*)?$/i.test(linkUrl)) {
            children.push({ object: 'block', type: 'bookmark', bookmark: { url: linkMatch[1] } });
          } else if (/github\.com\/[^/]+\/[^/]+/i.test(linkUrl)) {
            children.push({ object: 'block', type: 'bookmark', bookmark: { url: linkMatch[1] } });
          } else {
            children.push({ object: 'block', type: 'bookmark', bookmark: { url: linkMatch[1] } });
          }
          blockCount++;
        }
      } else {
        // V5.5.3: 拆分行内图片为独立 image 块，文字段落单独处理
        const inlineImgRe = /!\[([^\]]*)\]\((https?:\/\/[^)]+)\)/g;
        if (inlineImgRe.test(trimmedLine)) {
          inlineImgRe.lastIndex = 0;
          let lastIdx = 0, m2;
          while ((m2 = inlineImgRe.exec(trimmedLine)) !== null) {
            const before = trimmedLine.slice(lastIdx, m2.index).trim();
            if (before) {
              children.push({ object: 'block', type: 'paragraph', paragraph: { rich_text: parseMarkdownToRichText(before, siteOrigin) } });
              blockCount++;
            }
            let imgUrl = m2[2];
            if (imgUrl.includes('github.com') && imgUrl.includes('/blob/')) {
              imgUrl = imgUrl.replace('github.com', 'raw.githubusercontent.com').replace('/blob/', '/');
            }
            children.push({ object: 'block', type: 'image', image: { type: 'external', external: { url: imgUrl } } });
            blockCount++;
            lastIdx = m2.index + m2[0].length;
          }
          const after = trimmedLine.slice(lastIdx).trim();
          if (after) {
            children.push({ object: 'block', type: 'paragraph', paragraph: { rich_text: parseMarkdownToRichText(after, siteOrigin) } });
            blockCount++;
          }
        } else {
          children.push({
            object: 'block',
            type: 'paragraph',
            paragraph: { rich_text: parseMarkdownToRichText(trimmedLine, siteOrigin) }
          });
          blockCount++;
        }
      }

      i++; // V4.2.4: 移动到下一行
    }
  }

  return { properties, children };
}

// 保存到 Notion
// V4.0.6: 支持分批创建children（Notion API限制每次最多100个块）
// V4.2.3: 支持更新现有记录（通过URL查找，避免重复）
async function saveToNotion(postData, config) {
  console.log('[Discourse Saver→Notion] 开始保存...');
  console.log('[Discourse Saver→Notion] 标题:', postData.title);

  // 验证配置
  const validation = validateNotionConfig(config);
  if (!validation.valid) {
    throw new Error('配置错误：\n• ' + validation.errors.join('\n• '));
  }

  const token = config.notionToken.trim();
  const databaseId = formatNotionDatabaseId(config.notionDatabaseId);

  // 构建页面数据
  const pageData = buildNotionPageData(postData, config);

  // V4.2.5: 搜索现有记录（通过URL查找）
  const urlPropName = config.notionPropUrl || '链接';
  const existingPage = await searchNotionRecord(token, databaseId, postData.url, urlPropName);

  // V4.2.5 方案C：如果找到现有记录，先创建新页面，再归档旧页面
  // 这比逐块删除快得多（1次创建 + 1次归档 vs N次删除）
  const isUpdate = !!existingPage;
  if (isUpdate) {
    console.log('[Discourse Saver→Notion] 检测到重复链接，使用方案C更新...');
    console.log('[Discourse Saver→Notion] 旧页面ID:', existingPage.id);
  } else {
    console.log('[Discourse Saver→Notion] 创建新记录...');
  }

  // Notion API 每次最多100个children，需要分批处理
  const NOTION_CHILDREN_LIMIT = 100;
  const allChildren = pageData.children || [];
  const firstBatch = allChildren.slice(0, NOTION_CHILDREN_LIMIT);
  const remainingChildren = allChildren.slice(NOTION_CHILDREN_LIMIT);

  console.log(`[Discourse Saver→Notion] 总块数: ${allChildren.length}, 首批: ${firstBatch.length}, 剩余: ${remainingChildren.length}`);

  // 1. 创建页面（带首批children）
  let response;
  try {
    response = await fetch('https://api.notion.com/v1/pages', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Notion-Version': NOTION_API_VERSION,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        parent: { database_id: databaseId },
        properties: pageData.properties,
        children: firstBatch
      })
    });
  } catch (fetchError) {
    throw new Error(`网络连接失败\n\n💡 请检查网络连接后重试\n\n原始错误：${fetchError.message}`);
  }

  // 处理响应
  if (!response.ok) {
    let errorData = {};
    try {
      errorData = await response.json();
    } catch (e) {
      // 忽略 JSON 解析错误
    }
    throw new Error(parseNotionError(response.status, errorData, '保存到 Notion'));
  }

  const result = await response.json();
  const pageId = result.id;
  console.log('[Discourse Saver→Notion] 页面创建成功，ID:', pageId);

  // V5.3.1: 收集内容追加警告
  const contentWarnings = [];

  // 2. 如果有剩余children，分批追加
  if (remainingChildren.length > 0) {
    const totalBatches = Math.ceil(remainingChildren.length / NOTION_CHILDREN_LIMIT) + 1;
    console.log(`[Discourse Saver→Notion] 开始追加剩余 ${remainingChildren.length} 个块 (共${totalBatches}批)...`);

    for (let i = 0; i < remainingChildren.length; i += NOTION_CHILDREN_LIMIT) {
      const batch = remainingChildren.slice(i, i + NOTION_CHILDREN_LIMIT);
      const batchNum = Math.floor(i / NOTION_CHILDREN_LIMIT) + 2;

      try {
        const appendResponse = await fetch(`https://api.notion.com/v1/blocks/${pageId}/children`, {
          method: 'PATCH',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Notion-Version': NOTION_API_VERSION,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ children: batch })
        });

        if (!appendResponse.ok) {
          const failMsg = `批次${batchNum}/${totalBatches}追加失败(HTTP ${appendResponse.status})`;
          console.error(`[Discourse Saver→Notion] ${failMsg}`);
          contentWarnings.push(failMsg);
          // 继续处理其他批次，不中断
        } else {
          console.log(`[Discourse Saver→Notion] 批次${batchNum}/${totalBatches}追加成功 (${batch.length}个块)`);
        }

        // 防止请求过快
        if (i + NOTION_CHILDREN_LIMIT < remainingChildren.length) {
          await new Promise(r => setTimeout(r, 200));
        }
      } catch (appendError) {
        const failMsg = `批次${batchNum}/${totalBatches}追加异常: ${appendError.message}`;
        console.error(`[Discourse Saver→Notion] ${failMsg}`);
        contentWarnings.push(failMsg);
      }
    }
  }

  // V4.2.5 方案C：新页面创建成功后，归档旧页面
  if (isUpdate && existingPage) {
    console.log('[Discourse Saver→Notion] 新页面创建成功，开始归档旧页面...');
    const archived = await archiveNotionPage(token, existingPage.id);
    if (archived) {
      console.log('[Discourse Saver→Notion] 更新完成（方案C：创建新页面 + 归档旧页面）');
    } else {
      console.warn('[Discourse Saver→Notion] 旧页面归档失败，但新页面已创建');
    }
    return {
      success: true,
      action: 'updated',
      pageId: result.id,
      url: result.url,
      oldPageArchived: archived,
      contentWarnings  // V5.3.1: 传回内容追加警告
    };
  }

  console.log('[Discourse Saver→Notion] 保存完成');

  return {
    success: true,
    action: 'created',
    pageId: result.id,
    url: result.url,
    contentWarnings  // V5.3.1: 传回内容追加警告
  };
}

// 测试 Notion 连接
async function testNotionConnection(config) {
  console.log('[Discourse Saver→Notion] 测试连接...');

  // 验证配置
  const validation = validateNotionConfig(config);
  if (!validation.valid) {
    return {
      success: false,
      error: '配置验证失败：\n• ' + validation.errors.join('\n• ')
    };
  }

  const token = config.notionToken.trim();
  const databaseId = formatNotionDatabaseId(config.notionDatabaseId);

  // 查询 Database 信息
  let response;
  try {
    response = await fetch(`https://api.notion.com/v1/databases/${databaseId}`, {
      method: 'GET',
      cache: 'no-store',  // V5.3.1
      headers: {
        'Authorization': `Bearer ${token}`,
        'Notion-Version': NOTION_API_VERSION
      }
    });
  } catch (fetchError) {
    return {
      success: false,
      error: `网络连接失败：${fetchError.message}`
    };
  }

  if (!response.ok) {
    let errorData = {};
    try {
      errorData = await response.json();
    } catch (e) {
      // 忽略
    }
    return {
      success: false,
      error: parseNotionError(response.status, errorData, '连接 Database')
    };
  }

  const database = await response.json();
  const dbTitle = database.title?.[0]?.plain_text || '未命名 Database';
  const dbProperties = Object.keys(database.properties);

  // V4.0.2: 严格验证属性映射（包括类型检查）
  const propMappings = [
    { configKey: 'notionPropTitle', label: '标题', required: true, expectedType: 'title' },
    { configKey: 'notionPropUrl', label: '链接', required: true, expectedType: 'url' },
    { configKey: 'notionPropAuthor', label: '作者', required: false, expectedType: 'rich_text' },
    { configKey: 'notionPropCategory', label: '分类', required: false, expectedType: ['rich_text', 'select', 'multi_select'] },
    { configKey: 'notionPropSavedDate', label: '保存日期', required: false, expectedType: 'date' },
    { configKey: 'notionPropCommentCount', label: '评论数', required: false, expectedType: 'number' },
    { configKey: 'notionPropTags', label: '标签', required: false, expectedType: 'multi_select' }
  ];

  const errors = [];
  const warnings = [];
  const foundProps = [];

  for (const mapping of propMappings) {
    const configValue = config[mapping.configKey];
    if (configValue && configValue.trim()) {
      const propName = configValue.trim();
      const propInfo = database.properties[propName];

      if (!propInfo) {
        // 属性不存在
        if (mapping.required) {
          errors.push(`❌ ${mapping.label}「${propName}」：Database 中不存在此属性`);
        } else {
          warnings.push(`⚠️ ${mapping.label}「${propName}」：Database 中不存在（可选，保存时将跳过）`);
        }
      } else {
        // 属性存在，检查类型
        const actualType = propInfo.type;
        const expectedTypes = Array.isArray(mapping.expectedType) ? mapping.expectedType : [mapping.expectedType];

        if (expectedTypes.includes(actualType)) {
          foundProps.push(`✓ ${mapping.label}「${propName}」→ ${actualType} 类型`);
        } else {
          const expectedTypeStr = expectedTypes.join(' 或 ');
          if (mapping.required) {
            errors.push(`❌ ${mapping.label}「${propName}」：类型错误，当前是 ${actualType}，应为 ${expectedTypeStr}`);
          } else {
            warnings.push(`⚠️ ${mapping.label}「${propName}」：类型不匹配，当前是 ${actualType}，建议使用 ${expectedTypeStr}`);
          }
        }
      }
    } else if (mapping.required) {
      errors.push(`❌ ${mapping.label}：未配置属性名`);
    }
  }

  // 构建结果消息
  const hasErrors = errors.length > 0;
  let message = '';

  if (hasErrors) {
    message = `❌ 验证失败\n\n` +
      `📋 Database: ${dbTitle}\n\n` +
      `🔴 错误（必须修复）：\n${errors.join('\n')}\n`;
    if (warnings.length > 0) {
      message += `\n🟡 警告（可选）：\n${warnings.join('\n')}\n`;
    }
    message += `\n📊 Database 现有属性：\n`;
    for (const [propName, propInfo] of Object.entries(database.properties)) {
      message += `  • ${propName}（${propInfo.type}）\n`;
    }
    message += `\n💡 提示：请确保 Database 中的属性名和类型与配置完全匹配`;
  } else {
    message = `✅ 连接成功！\n\n` +
      `📋 Database: ${dbTitle}\n\n` +
      `🟢 已验证的属性：\n${foundProps.join('\n')}\n`;
    if (warnings.length > 0) {
      message += `\n🟡 警告（不影响保存）：\n${warnings.join('\n')}\n`;
    }
    message += `\n📊 Database 所有属性：\n`;
    for (const [propName, propInfo] of Object.entries(database.properties)) {
      message += `  • ${propName}（${propInfo.type}）\n`;
    }
  }

  return {
    success: !hasErrors,
    databaseName: dbTitle,
    properties: dbProperties,
    foundMappings: foundProps,
    errors: errors,
    warnings: warnings,
    message: message
  };
}

// 监听来自content script的消息
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {

  // ===== 日志相关消息 =====
  if (request.action === 'log') {
    addLog(request.level || 'INFO', request.source || 'unknown', request.message || '');
    return false; // 同步，不需要 sendResponse
  }
  if (request.action === 'getLogs') {
    (async () => {
      await flushLogs(); // 先刷写缓冲区
      const data = await chrome.storage.local.get({ [LOG_STORAGE_KEY]: [] });
      sendResponse({ logs: data[LOG_STORAGE_KEY] });
    })();
    return true;
  }
  if (request.action === 'clearLogs') {
    // 先取消待执行的刷写定时器，防止旧数据写回
    if (logFlushTimer) {
      clearTimeout(logFlushTimer);
      logFlushTimer = null;
    }
    logBuffer = [];
    chrome.storage.local.set({ [LOG_STORAGE_KEY]: [] }, () => {
      sendResponse({ success: true });
    });
    return true; // 异步响应
  }

  // V1.1.2: 打开选项页（从 content script 发消息触发）
  if (request.action === 'openOptionsPage') {
    chrome.runtime.openOptionsPage();
    return false;
  }

  // V1.1.5: 下载更新压缩包
  if (request.action === 'downloadUpdate') {
    (async () => {
      try {
        console.log('[Discourse Saver] 下载更新:', request.url, request.filename);
        const downloadId = await chrome.downloads.download({
          url: request.url,
          filename: request.filename || 'discourse-saver-update.zip',
          saveAs: true  // 让用户选择保存位置（方便找到扩展目录）
        });
        sendResponse({ success: true, downloadId });
      } catch (e) {
        console.warn('[Discourse Saver] 下载更新失败:', e);
        sendResponse({ success: false, error: e.message });
      }
    })();
    return true; // 异步响应
  }

  // V4.3.6: 处理 HTML 文件下载请求
  if (request.action === 'downloadHtml') {
    (async () => {
      try {
        console.log('[Discourse Saver] 收到 HTML 下载请求:', request.filename);

        // 清理文件名（Chrome downloads API 对文件名有严格要求）
        let safeFilename = request.filename
          .replace(/[<>:"|?*]/g, '')           // 移除Windows非法字符
          .replace(/\\/g, '/')                  // 统一使用正斜杠
          .replace(/\/+/g, '/')                 // 合并多个斜杠
          .replace(/^\//, '')                   // 移除开头的斜杠
          .replace(/\.\./g, '')                 // 移除 ..
          .trim();

        // 确保文件名不为空
        if (!safeFilename || safeFilename === '.html') {
          safeFilename = 'discourse-export.html';
        }

        console.log('[Discourse Saver] 清理后的文件名:', safeFilename);

        // 使用 data URL（Service Worker 不支持 URL.createObjectURL）
        const base64Content = btoa(unescape(encodeURIComponent(request.content)));
        const dataUrl = typeof URL.createObjectURL === 'function'
          ? URL.createObjectURL(new Blob([request.content], { type: 'text/html;charset=utf-8' }))
          : 'data:text/html;charset=utf-8;base64,' + base64Content;

        // 使用 chrome.downloads API 下载
        const downloadId = await chrome.downloads.download({
          url: dataUrl,
          filename: safeFilename,
          saveAs: false  // 不弹出保存对话框
        });

        console.log('[Discourse Saver] HTML 下载已启动, downloadId:', downloadId);

        sendResponse({ success: true, downloadId });
      } catch (error) {
        console.error('[Discourse Saver] HTML 下载失败:', error);
        sendResponse({ success: false, error: error.message });
      }
    })();
    return true; // 保持消息通道开放
  }

  // V1.1.2: 处理 MD 文件下载请求
  if (request.action === 'downloadMd') {
    (async () => {
      try {
        console.log('[Discourse Saver] 收到 MD 下载请求:', request.filename);

        let safeFilename = request.filename
          .replace(/[<>:"|?*]/g, '')
          .replace(/\\/g, '/')
          .replace(/\/+/g, '/')
          .replace(/^\//, '')
          .replace(/\.\./g, '')
          .trim();

        if (!safeFilename || safeFilename === '.md') {
          safeFilename = 'discourse-export.md';
        }

        console.log('[Discourse Saver] MD 清理后的文件名:', safeFilename);

        const base64Content = btoa(unescape(encodeURIComponent(request.content)));
        const dataUrl = typeof URL.createObjectURL === 'function'
          ? URL.createObjectURL(new Blob([request.content], { type: 'text/markdown;charset=utf-8' }))
          : 'data:text/markdown;charset=utf-8;base64,' + base64Content;

        const downloadId = await chrome.downloads.download({
          url: dataUrl,
          filename: safeFilename,
          saveAs: false
        });

        console.log('[Discourse Saver] MD 下载已启动, downloadId:', downloadId);
        sendResponse({ success: true, downloadId });
      } catch (error) {
        console.error('[Discourse Saver] MD 下载失败:', error);
        sendResponse({ success: false, error: error.message });
      }
    })();
    return true;
  }

  // V3.6.0: 处理动态脚本注入请求（来自 detector.js）
  if (request.action === 'injectContentScript') {
    console.log('[Discourse Saver] 收到脚本注入请求，URL:', request.tabUrl);
    bgLog('INFO', '收到注入请求: ' + (request.tabUrl || '').substring(0, 80));

    (async () => {
      try {
        const tabId = sender.tab?.id;
        if (!tabId) {
          console.error('[Discourse Saver] 无法获取标签页ID');
          bgLog('ERROR', '注入失败: 无法获取标签页ID');
          sendResponse({ success: false, error: '无法获取标签页ID' });
          return;
        }

        // content.js 内部通过版本号处理去重，此处直接注入

        // 注入 turndown 库
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ['lib/turndown.min.js']
        });
        console.log('[Discourse Saver] turndown.min.js 注入成功');

        // V4.2.6: 注入 marked 库（用于 Markdown → HTML 转换）
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ['lib/marked.min.js']
        });
        console.log('[Discourse Saver] marked.min.js 注入成功');

        // 注入主脚本
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ['content.js']
        });
        console.log('[Discourse Saver] content.js 注入成功');
        bgLog('INFO', '注入成功: tabId=' + tabId);

        sendResponse({ success: true });
      } catch (error) {
        console.error('[Discourse Saver] 脚本注入失败:', error);
        bgLog('ERROR', '注入失败: ' + error.message);
        sendResponse({ success: false, error: error.message });
      }
    })();

    return true; // 异步响应
  }

  // 解析外链最终跳转地址（short-url -> CDN）
  if (request.action === 'resolveFinalUrls') {
    (async () => {
      try {
        const inputUrls = Array.isArray(request.urls) ? request.urls : [];
        const resolvedMap = {};
        await Promise.all(inputUrls.map(async (url) => {
          try {
            let res = await fetch(url, {
              method: 'HEAD',
              credentials: 'include',
              cache: 'no-store',
              redirect: 'follow'
            });
            if (res.status === 405) {
              res = await fetch(url, {
                method: 'GET',
                credentials: 'include',
                cache: 'no-store',
                redirect: 'follow'
              });
            }
            if (res.ok && res.url && res.url !== url) {
              resolvedMap[url] = res.url;
            }
          } catch (_) {}
        }));
        sendResponse({ success: true, resolvedMap });
      } catch (error) {
        sendResponse({ success: false, error: error.message, resolvedMap: {} });
      }
    })();
    return true;
  }

  if (request.action === 'saveToFeishu') {
    console.log('[Discourse Saver→飞书] 收到保存请求');
    console.log('[Discourse Saver→飞书] 标题:', request.postData.title);
    console.log('[Discourse Saver→飞书] URL:', request.postData.url);
    bgLog('INFO', `[feishu] 收到保存请求: 标题=${(request.postData?.title || '').slice(0, 50)}`);

    (async () => {
      try {
        const { config, postData } = request;

        // V3.5.5: 传入标题用于搜索（因为飞书超链接字段的contains不搜索URL）
        const existingRecord = await findFeishuRecord(config, postData.url, postData.title);

        let result;
        if (existingRecord) {
          // 更新现有记录
          console.log('[Discourse Saver→飞书] 找到现有记录，更新中...');
          result = await updateFeishuRecord(config, existingRecord.record_id, postData);
          bgLog('INFO', `[feishu] 保存请求处理完成: action=updated, record_id=${existingRecord.record_id}`);
          sendResponse({ success: true, action: 'updated', record: result, uploadWarnings: result._uploadWarnings || [] });
        } else {
          // 新增记录
          result = await saveToFeishu(config, postData);
          bgLog('INFO', '[feishu] 保存请求处理完成: action=created');
          sendResponse({ success: true, action: 'created', record: result, uploadWarnings: result._uploadWarnings || [] });
        }
      } catch (error) {
        console.error('[Discourse Saver→飞书] 保存失败:', error);
        bgLog('ERROR', `[feishu] 保存请求失败: ${error.message}`);
        sendResponse({ success: false, error: error.message });
      }
    })();

    // 返回true表示异步响应
    return true;
  }

  if (request.action === 'testFeishuConnection') {
    console.log('[Discourse Saver→飞书] 测试连接');
    bgLog('INFO', '[feishu] 开始测试连接');

    (async () => {
      try {
        const { apiDomain, appId, appSecret, appToken, tableId } = request.config;
        const domain = apiDomain || 'feishu';
        const baseUrl = getApiBaseUrl(domain);

        // 步骤0: 验证配置参数格式
        console.log('[Discourse Saver→飞书] 步骤0: 验证配置参数...');
        try {
          validateFeishuConfig(request.config);
        } catch (validationError) {
          sendResponse({ success: false, error: validationError.message });
          return;
        }

        // 步骤1: 测试获取 token
        console.log('[Discourse Saver→飞书] 步骤1: 获取 token...');
        const token = await getFeishuToken(appId, appSecret, domain);
        console.log('[Discourse Saver→飞书] Token 获取成功');

        // 步骤2: 获取表格字段列表
        console.log('[Discourse Saver→飞书] 步骤2: 获取表格字段列表...');
        const fieldsUrl = `${baseUrl}/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/fields`;
        console.log('[Discourse Saver→飞书] 字段列表 API URL:', fieldsUrl);

        let fieldsResponse;
        try {
          fieldsResponse = await fetch(fieldsUrl, {
            method: 'GET',
            cache: 'no-store',  // V5.3.1
            headers: {
              'Authorization': `Bearer ${token}`
            }
          });
        } catch (fetchError) {
          throw new Error(`网络连接失败\n\n💡 可能原因：\n• 无法访问飞书服务器\n• 网络连接不稳定\n\n原始错误：${fetchError.message}`);
        }

        const fieldsData = await safeParseJson(fieldsResponse, '获取字段列表');

        if (fieldsData.code !== 0) {
          throw new Error(parseFeishuError(fieldsData.code, fieldsData.msg, '获取字段列表'));
        }

        // 步骤3: 验证字段
        console.log('[Discourse Saver→飞书] 步骤3: 验证字段配置...');
        const fields = fieldsData.data?.items || [];

        // 飞书字段类型映射
        const FIELD_TYPES = {
          TEXT: 1,        // 文本
          NUMBER: 2,      // 数字
          DATE: 5,        // 日期
          URL: 15,        // 超链接
          ATTACHMENT: 17  // 附件
        };

        // 必需字段配置（V4.3.7: 9个字段，新增分类和标签）
        const REQUIRED_FIELDS = [
          { name: '标题', type: [FIELD_TYPES.TEXT], desc: '文本' },
          { name: '链接', type: [FIELD_TYPES.URL], desc: '超链接' },
          { name: '作者', type: [FIELD_TYPES.TEXT, FIELD_TYPES.URL], desc: '文本或超链接' },
          { name: '分类', type: [FIELD_TYPES.TEXT], desc: '文本' },
          { name: '标签', type: [FIELD_TYPES.TEXT], desc: '文本' },
          { name: '保存时间', type: [FIELD_TYPES.DATE], desc: '日期' },
          { name: '评论数', type: [FIELD_TYPES.NUMBER], desc: '数字' },
          { name: '附件', type: [FIELD_TYPES.ATTACHMENT], desc: '附件' },
          { name: '正文', type: [FIELD_TYPES.TEXT], desc: '文本' }
        ];

        // 构建字段映射
        const fieldMap = {};
        fields.forEach(field => {
          fieldMap[field.field_name] = {
            type: field.type,
            typeName: getFieldTypeName(field.type)
          };
        });

        // 验证字段
        const missingFields = [];
        const wrongTypeFields = [];

        REQUIRED_FIELDS.forEach(required => {
          const existing = fieldMap[required.name];

          if (!existing) {
            // 字段不存在
            missingFields.push(`「${required.name}」(类型: ${required.desc})`);
          } else if (!required.type.includes(existing.type)) {
            // 字段类型不匹配
            const expectedTypeNames = required.type.map(t => getFieldTypeName(t)).join(' / ');
            wrongTypeFields.push(
              `「${required.name}」(期望: ${required.desc} [${expectedTypeNames}], 实际: ${existing.typeName})`
            );
          }
        });

        // 如果有错误，返回详细提示
        if (missingFields.length > 0 || wrongTypeFields.length > 0) {
          let errorMsg = '字段配置有误：\n\n';

          if (missingFields.length > 0) {
            errorMsg += `❌ 缺失字段（${missingFields.length}个）：\n`;
            errorMsg += missingFields.map(f => `  • ${f}`).join('\n');
            errorMsg += '\n\n';
          }

          if (wrongTypeFields.length > 0) {
            errorMsg += `⚠️ 字段类型错误（${wrongTypeFields.length}个）：\n`;
            errorMsg += wrongTypeFields.map(f => `  • ${f}`).join('\n');
            errorMsg += '\n\n';
          }

          errorMsg += '请在飞书多维表格中创建或修正这些字段。\n';
          errorMsg += '详细要求请参考 README.md 的「飞书配置教程」。';

          throw new Error(errorMsg);
        }

        // 步骤4: 测试访问记录
        console.log('[Discourse Saver→飞书] 步骤4: 测试访问表格记录...');
        const recordsUrl = `${baseUrl}/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records?page_size=1`;

        let recordsResponse;
        try {
          recordsResponse = await fetch(recordsUrl, {
            method: 'GET',
            cache: 'no-store',  // V5.3.1
            headers: {
              'Authorization': `Bearer ${token}`
            }
          });
        } catch (fetchError) {
          throw new Error(`网络连接失败\n\n💡 请检查网络连接后重试\n\n原始错误：${fetchError.message}`);
        }

        const recordsData = await safeParseJson(recordsResponse, '访问表格记录');

        if (recordsData.code !== 0) {
          throw new Error(parseFeishuError(recordsData.code, recordsData.msg, '访问表格记录'));
        }

        const recordCount = recordsData.data?.total || 0;
        const domainName = domain === 'lark' ? 'Lark 国际版' : '飞书国内版';

        // 显示检测到的字段列表
        const detectedFields = fields.map(f => f.field_name).join('、');
        const requiredFieldNames = REQUIRED_FIELDS.map(f => f.name).join('、');

        sendResponse({
          success: true,
          message: `✅ 连接成功！\n\n` +
                   `📋 配置验证通过：\n` +
                   `  • API 版本：${domainName}\n` +
                   `  • 应用认证：通过\n` +
                   `  • 表格访问：正常\n` +
                   `  • 现有记录：${recordCount} 条\n\n` +
                   `📝 字段验证通过（9个必需字段）：\n` +
                   `  ${requiredFieldNames}\n\n` +
                   `📊 当前数据表的所有字段：\n` +
                   `  ${detectedFields}`
        });
        bgLog('INFO', '[feishu] 测试连接成功');
      } catch (error) {
        console.error('[Discourse Saver→飞书] 测试连接失败:', error);
        bgLog('ERROR', `[feishu] 测试连接失败: ${error.message}`);
        sendResponse({ success: false, error: error.message });
      }
    })();

    return true;
  }

  // ============================================
  // Notion 消息处理 (V4.0.1 新增)
  // ============================================

  // 保存到 Notion
  if (request.action === 'saveToNotion') {
    console.log('[Discourse Saver→Notion] === 收到保存请求 ===');
    console.log('[Discourse Saver→Notion] 标题:', request.postData?.title);
    console.log('[Discourse Saver→Notion] URL:', request.postData?.url);
    console.log('[Discourse Saver→Notion] 数据库ID:', request.config?.notionDatabaseId);
    bgLog('INFO', `[notion] 收到保存请求: 标题=${(request.postData?.title || '').slice(0, 50)}`);

    (async () => {
      try {
        const { config, postData } = request;
        const result = await saveToNotion(postData, config);
        bgLog('INFO', `[notion] 保存完成: action=${result?.action || 'unknown'}`);
        sendResponse(result);
      } catch (error) {
        console.error('[Discourse Saver→Notion] 保存失败:', error);
        bgLog('ERROR', `[notion] 保存失败: ${error.message}`);
        sendResponse({ success: false, error: error.message });
      }
    })();

    return true;
  }

  // 测试 Notion 连接
  if (request.action === 'testNotionConnection') {
    console.log('[Discourse Saver→Notion] 收到测试连接请求');
    bgLog('INFO', '[notion] 开始测试连接');

    (async () => {
      try {
        const result = await testNotionConnection(request.config);
        bgLog('INFO', `[notion] 测试连接完成: success=${!!result?.success}`);
        sendResponse(result);
      } catch (error) {
        console.error('[Discourse Saver→Notion] 测试连接失败:', error);
        bgLog('ERROR', `[notion] 测试连接失败: ${error.message}`);
        sendResponse({ success: false, error: error.message });
      }
    })();

    return true;
  }

  // 保存到语雀
  if (request.action === 'saveToYuque') {
    console.log('[Discourse Saver→语雀] 收到保存请求');
    bgLog('INFO', `[yuque] 收到保存请求: 标题=${(request.postData?.title || '').slice(0, 50)}`);

    (async () => {
      try {
        const { config, postData } = request;
        const result = await saveToYuque(postData, config);
        bgLog('INFO', `[yuque] 保存完成: action=${result?.action || 'unknown'}`);
        sendResponse(result);
      } catch (error) {
        console.error('[Discourse Saver→语雀] 保存失败:', error);
        bgLog('ERROR', `[yuque] 保存失败: ${error.message}`);
        sendResponse({ success: false, error: error.message });
      }
    })();

    return true;
  }

  // 测试语雀连接
  if (request.action === 'testYuqueConnection') {
    console.log('[Discourse Saver→语雀] 收到测试连接请求');
    bgLog('INFO', '[yuque] 开始测试连接');

    (async () => {
      try {
        const result = await testYuqueConnection(request.config);
        bgLog('INFO', `[yuque] 测试连接完成: success=${!!result?.success}`);
        sendResponse(result);
      } catch (error) {
        console.error('[Discourse Saver→语雀] 测试连接失败:', error);
        bgLog('ERROR', `[yuque] 测试连接失败: ${error.message}`);
        sendResponse({ success: false, error: error.message });
      }
    })();

    return true;
  }

  // V5.3: 下载媒体文件到 Vault（通过 Obsidian Local REST API）
  if (request.action === 'downloadMediaToVault') {
    const { config, mediaUrls, vaultMediaPath, mediaFolderName, forumOrigin } = request;
    downloadMediaToVault(config, mediaUrls, vaultMediaPath, mediaFolderName, forumOrigin)
      .then(results => sendResponse({ results }))
      .catch(err => sendResponse({ error: err.message, results: [] }));
    return true;
  }

  // ==================== 思源笔记 ====================
  if (request.action === 'saveToSiyuan') {
    const { config, data } = request;
    bgLog('INFO', `[siyuan] 收到保存请求: 标题=${(data?.title || '').slice(0, 50)}`);
    saveToSiyuan(config, data)
      .then(result => {
        bgLog('INFO', `[siyuan] 保存完成: path=${result?.path || ''}`);
        sendResponse({ success: true, message: '已保存到思源笔记', data: result });
      })
      .catch(err => {
        bgLog('ERROR', `[siyuan] 保存失败: ${err.message}`);
        sendResponse({ success: false, error: err.message });
      });
    return true;
  }

  if (request.action === 'testSiyuanConnection') {
    const { config } = request;
    bgLog('INFO', '[siyuan] 开始测试连接');
    testSiyuanConnection(config)
      .then(result => {
        bgLog('INFO', `[siyuan] 测试连接完成: success=${!!result?.success}`);
        sendResponse(result);
      })
      .catch(err => {
        bgLog('ERROR', `[siyuan] 测试连接失败: ${err.message}`);
        sendResponse({ success: false, error: err.message });
      });
    return true;
  }

  // ==================== WebDAV ====================
  if (request.action === 'saveToWebDAV') {
    console.log('[Discourse Saver→WebDAV] 收到保存请求');
    bgLog('INFO', `[webdav] 收到保存请求: 标题=${(request.postData?.title || '').slice(0, 50)}`);

    (async () => {
      try {
        const { config, postData } = request;
        const result = await saveToWebDAV(postData, config);
        bgLog('INFO', `[webdav] 保存完成: success=${!!result?.success}`);
        sendResponse(result);
      } catch (error) {
        console.error('[Discourse Saver→WebDAV] 保存失败:', error);
        bgLog('ERROR', `[webdav] 保存失败: ${error.message}`);
        sendResponse({ success: false, error: error.message });
      }
    })();

    return true;
  }

  if (request.action === 'testWebDAVConnection') {
    console.log('[Discourse Saver→WebDAV] 收到测试连接请求');
    bgLog('INFO', '[webdav] 开始测试连接');

    (async () => {
      try {
        const result = await testWebDAVConnection(request.config);
        bgLog('INFO', `[webdav] 测试连接完成: success=${!!result?.success}`);
        sendResponse(result);
      } catch (error) {
        console.error('[Discourse Saver→WebDAV] 测试连接失败:', error);
        bgLog('ERROR', `[webdav] 测试连接失败: ${error.message}`);
        sendResponse({ success: false, error: error.message });
      }
    })();

    return true;
  }

  // ==================== 百度网盘 ====================
  if (request.action === 'baiduOAuth') {
    console.log('[Discourse Saver→百度] 开始设备码授权流程');
    bgLog('INFO', '[baidu] 开始设备码授权流程');

    (async () => {
      try {
        const tokenInfo = await baiduOAuthAuthorize();
        await new Promise((resolve) => {
          chrome.storage.sync.set({ baiduTokenInfo: tokenInfo }, resolve);
        });
        bgLog('INFO', `[baidu] 授权成功, token 过期时间: ${new Date(tokenInfo.expiresAt).toLocaleString()}`);
        sendResponse({ success: true, message: '百度网盘授权成功' });
      } catch (error) {
        console.error('[Discourse Saver→百度] 授权失败:', error);
        bgLog('ERROR', `[baidu] 授权失败: ${error.message}`);
        sendResponse({ success: false, error: error.message });
      }
    })();

    return true;
  }

  if (request.action === 'saveToBaidu') {
    console.log('[Discourse Saver→百度] 收到保存请求');
    bgLog('INFO', `[baidu] 收到保存请求: 标题=${(request.postData?.title || '').slice(0, 50)}`);

    (async () => {
      try {
        const { config, postData } = request;
        const result = await saveToBaidu(postData, config);
        bgLog('INFO', `[baidu] 保存完成: success=${!!result?.success}`);
        sendResponse(result);
      } catch (error) {
        console.error('[Discourse Saver→百度] 保存失败:', error);
        bgLog('ERROR', `[baidu] 保存失败: ${error.message}`);
        sendResponse({ success: false, error: error.message });
      }
    })();

    return true;
  }

  if (request.action === 'testBaiduConnection') {
    console.log('[Discourse Saver→百度] 收到测试连接请求');
    bgLog('INFO', '[baidu] 开始测试连接');

    (async () => {
      try {
        const result = await testBaiduConnection();
        bgLog('INFO', `[baidu] 测试连接完成: success=${!!result?.success}`);
        sendResponse(result);
      } catch (error) {
        console.error('[Discourse Saver→百度] 测试连接失败:', error);
        bgLog('ERROR', `[baidu] 测试连接失败: ${error.message}`);
        sendResponse({ success: false, error: error.message });
      }
    })();

    return true;
  }
});

// ==================== 下载媒体到 Vault ====================

async function downloadMediaToVault(config, mediaUrls, vaultMediaPath, mediaFolderName, forumOrigin = '') {
  const sanitizePathSegment = (seg, maxLen = 72) => {
    let s = String(seg || '')
      .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/g, '');
    if (!s) s = 'untitled';
    if (s.length > maxLen) s = s.substring(0, maxLen).replace(/[. ]+$/g, '');
    return s || 'untitled';
  };
  const sanitizeVaultPath = (path) => String(path || '')
    .split('/')
    .filter(Boolean)
    .map(seg => sanitizePathSegment(seg))
    .join('/');

  const port = config.restApiPort || 27123;
  let apiBase = `http://127.0.0.1:${port}`;

  // HTTP优先，失败时自动升级到HTTPS（端口+1）
  let useHttps = false;
  try {
    const probeResp = await fetch(`${apiBase}/`, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${config.restApiKey}` }
    });
    if (!probeResp.ok) throw new Error(`HTTP ${probeResp.status}`);
  } catch (e) {
    // HTTP 失败，升级到 HTTPS（端口+1）
    const httpsPort = port + 1;
    useHttps = true;
    apiBase = `https://127.0.0.1:${httpsPort}`;
    bgLog('WARN', `HTTP 连接失败，自动升级到 HTTPS: ${apiBase}`);
  }

  const safeVaultMediaPath = sanitizeVaultPath(vaultMediaPath || mediaFolderName || 'media');
  bgLog('INFO', `媒体下载开始: ${mediaUrls.length}个文件, API=${apiBase}, path=${safeVaultMediaPath}`);
  const results = [];
  const existingNames = [];

  for (let i = 0; i < mediaUrls.length; i++) {
    const media = mediaUrls[i];
    // V5.5.4: 兜底处理未解析的 upload:// URL（正常应在 content.js 中转换）
    let fetchUrl = media.url;
    if (fetchUrl.startsWith('upload://') && forumOrigin) {
      fetchUrl = forumOrigin + '/uploads/short-url/' + fetchUrl.slice(9);
      bgLog('WARN', `upload:// 兜底转换: ${media.url} → ${fetchUrl}`);
    } else if (fetchUrl.startsWith('upload://')) {
      bgLog('WARN', `upload:// URL 无法解析（缺少 forumOrigin），跳过: ${media.url}`);
      results.push({ originalUrl: media.url, localName: null, relativePath: null, success: false, error: 'upload:// URL 未解析' });
      continue;
    }
    try {
      // 1. 下载媒体文件
      // V5.5.7: 优先使用 content.js 预取的二进制数据（已携带页面 Cookie）
      // Service Worker 的 credentials: 'include' 不带页面 Cookie，必须由 content.js 预取
      let binaryData;
      if (media.binaryBase64) {
        const binaryStr = atob(media.binaryBase64);
        const bytes = new Uint8Array(binaryStr.length);
        for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
        binaryData = bytes.buffer;
        bgLog('INFO', `使用预取数据: ${fetchUrl} (${binaryData.byteLength}B)`);
      } else {
        // 兜底：直接 fetch（仅对无需认证的公开图片有效）
        bgLog('WARN', `无预取数据，直接 fetch（可能因缺少 Cookie 失败）: ${fetchUrl}`);
        const response = await fetch(fetchUrl, { cache: 'no-store' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        binaryData = await response.arrayBuffer();
      }

      // 2. 提取文件名（优先使用 fileNameHint，其次从 URL 提取）
      // V1.1.2: 支持附件文件名，改进文件名提取逻辑
      const MIME_EXTENSION_MAP = {
        'application/pdf': '.pdf',
        'application/msword': '.doc',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
        'application/vnd.ms-excel': '.xls',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
        'application/vnd.ms-powerpoint': '.ppt',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
        'application/zip': '.zip',
        'application/x-zip-compressed': '.zip',
        'application/x-7z-compressed': '.7z',
        'application/x-rar-compressed': '.rar',
        'application/gzip': '.gz',
        'text/csv': '.csv',
        'text/plain': '.txt',
        'text/markdown': '.md',
        'application/json': '.json',
        'application/xml': '.xml',
        'text/xml': '.xml',
        'image/png': '.png',
        'image/jpeg': '.jpg',
        'image/gif': '.gif',
        'image/webp': '.webp',
        'image/svg+xml': '.svg',
        'video/mp4': '.mp4',
        'video/webm': '.webm',
        'video/quicktime': '.mov'
      };

      let fileName;
      // 优先使用 fileNameHint（来自 documentEmbed 等）
      if (media.fileNameHint) {
        fileName = media.fileNameHint;
      } else {
        try {
          const urlObj = new URL(fetchUrl);
          fileName = urlObj.pathname.split('/').pop() || `media_${i}`;
        } catch(e) {
          fileName = `media_${i}`;
        }
      }
      // 清理文件名
      fileName = decodeURIComponent(fileName).replace(/[<>:"\/\\|?*\u0000-\u001F]/g, '_').replace(/\s+/g, '_').trim();
      if (!fileName.includes('.')) {
        // 从 mimeType 推断扩展名
        const ext = MIME_EXTENSION_MAP[media.mimeType] || (media.type === 'video' ? '.mp4' : media.type === 'attachment' ? '.bin' : '.jpg');
        fileName += ext;
      }

      // 3. 去重文件名
      let finalName = fileName;
      let counter = 1;
      while (existingNames.includes(finalName)) {
        const dotIdx = fileName.lastIndexOf('.');
        if (dotIdx > 0) {
          finalName = fileName.substring(0, dotIdx) + `_${counter}` + fileName.substring(dotIdx);
        } else {
          finalName = fileName + `_${counter}`;
        }
        counter++;
      }
      existingNames.push(finalName);

      // 4. 通过 REST API 写入 Vault
      const filePath = `${safeVaultMediaPath}/${finalName}`;
      // 对路径各段分别编码，保留 / 分隔符
      const encodedPath = filePath.split('/').map(seg => encodeURIComponent(seg)).join('/');
      const putResponse = await fetch(`${apiBase}/vault/${encodedPath}`, {
        method: 'PUT',
        headers: {
          'Authorization': `Bearer ${config.restApiKey}`,
          'Content-Type': 'application/octet-stream'
        },
        body: binaryData
      });

      if (!putResponse.ok) {
        throw new Error(`REST API ${putResponse.status}`);
      }

      // V1.1.2: 详细日志，记录协议类型
      bgLog('INFO', `媒体文件已保存: ${finalName} → Vault路径: ${filePath} (${binaryData.byteLength}B, 协议: ${useHttps ? 'HTTPS' : 'HTTP'})`);

      results.push({
        originalUrl: media.url,
        sourceUrl: media.originalUrl || media.url,
        localName: finalName,
        relativePath: `${safeVaultMediaPath}/${finalName}`,
        success: true
      });
    } catch (err) {
      console.warn(`[Discourse Saver] 下载媒体失败: ${media.url}`, err);
      results.push({
        originalUrl: media.url,
        sourceUrl: media.originalUrl || media.url,
        localName: null,
        relativePath: null,
        success: false,
        error: err.message
      });
    }
  }

  // 将结果写入日志供选项页查看
  const logEntries = results.map(r => ({
    time: Date.now(),
    file: r.localName || r.originalUrl,
    success: r.success,
    error: r.error || null
  }));
  chrome.storage.local.get({ obsidianLogs: [] }, (data) => {
    const logs = (data.obsidianLogs || []).concat(logEntries);
    // 只保留最近200条
    chrome.storage.local.set({ obsidianLogs: logs.slice(-200) });
  });

  return results;
}

// ==================== 语雀 API ====================

const YUQUE_API_BASE = 'https://www.yuque.com/api/v2';

// 语雀 API 请求封装
async function yuqueApiRequest(path, options = {}) {
  const { token, method = 'GET', body } = options;

  const headers = {
    'X-Auth-Token': token,
    'Content-Type': 'application/json; charset=UTF-8',
    'User-Agent': 'Discourse-Saver-Extension'
  };

  const fetchOptions = { method, headers };
  // V5.3.1: GET 请求禁用缓存
  if (method === 'GET') {
    fetchOptions.cache = 'no-store';
  }
  if (body) {
    fetchOptions.body = JSON.stringify(body);
  }

  const response = await fetch(`${YUQUE_API_BASE}${path}`, fetchOptions);

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    let errorMsg = `HTTP ${response.status}`;
    try {
      const errorJson = JSON.parse(errorText);
      errorMsg = errorJson.message || errorMsg;
    } catch(e) {
      if (errorText) errorMsg += `: ${errorText.substring(0, 200)}`;
    }
    throw new Error(errorMsg);
  }

  return await response.json();
}

// 保存到语雀
async function saveToYuque(postData, config) {
  const { yuqueToken, yuqueRepoNamespace, yuqueDocPublic } = config;
  const { title, content, url, author, category, tags, commentCount } = postData;

  // 生成 slug（从标题或URL）
  const slug = generateYuqueSlug(title, url);

  // 构建文档内容：在 Markdown 前面加上元数据
  let docBody = content;
  if (url || author || category) {
    let meta = '> ';
    if (url) meta += `原文: ${url}`;
    if (author) meta += ` | 作者: ${author}`;
    if (category) meta += ` | 分类: ${category}`;
    if (tags && tags.length > 0) meta += ` | 标签: ${tags.join(', ')}`;
    docBody = meta + '\n\n---\n\n' + content;
  }

  // 先检查是否已存在同名文档
  let existingDoc = null;
  try {
    const listResult = await yuqueApiRequest(`/repos/${encodeURIComponent(yuqueRepoNamespace)}/docs`, {
      token: yuqueToken
    });
    if (listResult.data) {
      existingDoc = listResult.data.find(doc => doc.slug === slug);
    }
  } catch (e) {
    // 忽略列表获取失败，继续创建
    console.log('[Discourse Saver→语雀] 获取文档列表失败，将直接创建:', e.message);
  }

  if (existingDoc) {
    // 更新已有文档
    console.log('[Discourse Saver→语雀] 发现同名文档，更新...');
    const updateResult = await yuqueApiRequest(
      `/repos/${encodeURIComponent(yuqueRepoNamespace)}/docs/${existingDoc.id}`,
      {
        token: yuqueToken,
        method: 'PUT',
        body: {
          title: title,
          body: docBody,
          public: parseInt(yuqueDocPublic) || 0
        }
      }
    );
    return {
      success: true,
      action: 'updated',
      docId: updateResult.data?.id,
      docUrl: `https://www.yuque.com/${yuqueRepoNamespace}/${slug}`
    };
  } else {
    // 创建新文档
    const createResult = await yuqueApiRequest(
      `/repos/${encodeURIComponent(yuqueRepoNamespace)}/docs`,
      {
        token: yuqueToken,
        method: 'POST',
        body: {
          title: title,
          slug: slug,
          body: docBody,
          format: 'markdown',
          public: parseInt(yuqueDocPublic) || 0
        }
      }
    );
    return {
      success: true,
      action: 'created',
      docId: createResult.data?.id,
      docUrl: `https://www.yuque.com/${yuqueRepoNamespace}/${slug}`
    };
  }
}

// 生成语雀文档 slug
function generateYuqueSlug(title, url) {
  // 从 URL 提取 topic ID 作为 slug 的一部分（确保唯一性）
  let topicId = '';
  const match = url?.match(/\/t\/[^/]+\/(\d+)/);
  if (match) {
    topicId = match[1];
  }

  // 将标题转为 slug（移除特殊字符，保留中文和字母数字）
  let slug = title
    .replace(/[<>:"/\\|?*#\[\](){}@!$%^&=+`~,;']/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .substring(0, 50);

  if (topicId) {
    slug = `discourse-${topicId}-${slug}`;
  }

  return slug || `discourse-${Date.now()}`;
}

// 测试语雀连接
async function testYuqueConnection(config) {
  const { yuqueToken, yuqueRepoNamespace } = config;

  // 1. 验证 Token：获取用户信息
  const userResult = await yuqueApiRequest('/user', { token: yuqueToken });
  const userName = userResult.data?.name || userResult.data?.login || '未知';
  const userLogin = userResult.data?.login || '';

  // 2. 如果提供了 namespace，验证知识库
  if (yuqueRepoNamespace) {
    try {
      const repoResult = await yuqueApiRequest(
        `/repos/${encodeURIComponent(yuqueRepoNamespace)}`,
        { token: yuqueToken }
      );
      const repoName = repoResult.data?.name || yuqueRepoNamespace;
      const docCount = repoResult.data?.items_count || 0;
      return {
        success: true,
        message: `连接成功！用户: ${userName}，知识库「${repoName}」（${docCount}篇文档）`
      };
    } catch (repoError) {
      return {
        success: false,
        error: `用户验证成功（${userName}），但知识库「${yuqueRepoNamespace}」访问失败: ${repoError.message}`
      };
    }
  }

  // 3. 没有提供 namespace，列出知识库供用户选择
  try {
    const reposResult = await yuqueApiRequest(
      `/users/${userLogin}/repos`,
      { token: yuqueToken }
    );
    const repos = reposResult.data || [];
    if (repos.length === 0) {
      return {
        success: true,
        message: `连接成功！用户: ${userName}。暂无知识库，请先在语雀创建一个知识库。`
      };
    }

    const repoList = repos.slice(0, 10).map(r =>
      `• ${r.namespace} —「${r.name}」(${r.items_count || 0}篇)`
    ).join('\n');

    return {
      success: true,
      message: `连接成功！用户: ${userName}\n\n可用知识库:\n${repoList}\n\n请复制 namespace 填入上方输入框。`
    };
  } catch (listError) {
    return {
      success: true,
      message: `连接成功！用户: ${userName}。获取知识库列表失败: ${listError.message}，请手动输入 namespace。`
    };
  }
}

// 辅助函数：获取字段类型名称
function getFieldTypeName(typeCode) {
  const typeNames = {
    1: '文本',
    2: '数字',
    3: '单选',
    4: '多选',
    5: '日期',
    7: '复选框',
    11: '人员',
    13: '电话号码',
    15: '超链接',
    17: '附件',
    18: '单向关联',
    21: '查找引用',
    22: '公式',
    23: '双向关联'
  };
  return typeNames[typeCode] || `未知类型(${typeCode})`;
}

// ==================== 思源笔记 API ====================

async function saveToSiyuan(config, data) {
  const apiUrl = (config.siyuanApiUrl || 'http://127.0.0.1:6806').replace(/\/+$/, '');
  const token = config.siyuanToken || '';
  const notebook = config.siyuanNotebook;
  const rawPath = config.siyuanSavePath || '/Discourse收集箱';

  if (!notebook) {
    throw new Error('请先配置思源笔记笔记本 ID');
  }

  // 构建保存路径
  let siteName = 'unknown';
  try {
    siteName = new URL(data.url).hostname.replace(/^www\./, '');
  } catch (e) {}
  const safeTitle = (data.title || 'Discourse-' + Date.now())
    .replace(/[\/\\:*?"<>|]/g, '-')
    .replace(/\s+/g, '-')
    .substring(0, 80);

  const basePath = rawPath.startsWith('/') ? rawPath : '/' + rawPath;
  const fullPath = `${basePath}/${siteName}/${safeTitle}`;

  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Token ${token}`;

  // 创建文档
  const createResp = await fetch(`${apiUrl}/api/filetree/createDocWithMd`, {
    method: 'POST',
    headers: headers,
    body: JSON.stringify({
      notebook: notebook,
      path: fullPath,
      markdown: data.markdown
    })
  });

  const createData = await createResp.json();
  if (createData.code !== 0) {
    throw new Error(createData.msg || '创建文档失败');
  }

  // 设置文档属性
  const docId = typeof createData.data === 'string' ? createData.data : (createData.data?.id || createData.data);
  if (docId) {
    try {
      await fetch(`${apiUrl}/api/attr/setBlockAttrs`, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify({
          id: docId,
          attrs: {
            'custom-source-url': data.url || '',
            'custom-author': data.author || '',
            'custom-category': data.category || '',
            'custom-tags': Array.isArray(data.tags) ? data.tags.join(', ') : (data.tags || ''),
            'custom-saved-by': 'Discourse Saver V5.4.0'
          }
        })
      });
    } catch (e) {
      console.warn('[Discourse Saver] 设置思源文档属性失败:', e);
    }
  }

  return createData.data;
}

async function testSiyuanConnection(config) {
  const apiUrl = (config.siyuanApiUrl || 'http://127.0.0.1:6806').replace(/\/+$/, '');
  const token = config.siyuanToken || '';
  const notebookId = config.siyuanNotebook || '';

  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Token ${token}`;

  // 测试版本
  const versionResp = await fetch(`${apiUrl}/api/system/version`, {
    method: 'POST',
    headers: headers,
    body: '{}'
  });
  const versionData = await versionResp.json();
  if (versionData.code !== 0) {
    return { success: false, error: versionData.msg || '连接失败' };
  }

  let message = '连接成功！思源笔记版本: ' + versionData.data;

  // 列出笔记本
  const nbResp = await fetch(`${apiUrl}/api/notebook/lsNotebooks`, {
    method: 'POST',
    headers: headers,
    body: '{}'
  });
  const nbData = await nbResp.json();

  if (nbData.code === 0 && nbData.data && nbData.data.notebooks) {
    const openNbs = nbData.data.notebooks.filter(nb => !nb.closed);
    if (notebookId) {
      const found = openNbs.find(nb => nb.id === notebookId);
      if (found) {
        message += ' | 笔记本: ' + found.name;
      } else {
        message += ' | 笔记本ID未找到，可用: ' + openNbs.map(nb => nb.name + '(' + nb.id + ')').join(', ');
      }
    } else if (openNbs.length > 0) {
      message += ' | 可用笔记本: ' + openNbs.map(nb => nb.name + '(' + nb.id + ')').join(', ');
    }
  }

  return { success: true, message: message };
}

// ==================== WebDAV ====================

function webdavAuthHeader(username, password) {
  return 'Basic ' + btoa(unescape(encodeURIComponent(username + ':' + password)));
}

async function webdavEnsureDirectory(baseUrl, path, username, password) {
  const auth = webdavAuthHeader(username, password);
  const segments = path.split('/').filter(Boolean);
  let currentPath = '';
  for (const seg of segments) {
    currentPath += '/' + seg;
    const dirUrl = baseUrl.replace(/\/$/, '') + currentPath;
    try {
      const mkcolResp = await fetch(dirUrl, {
        method: 'MKCOL',
        headers: { 'Authorization': auth }
      });
      // 201=创建成功, 207=多状态, 405=已存在, 409=冲突(已存在)
      if (![201, 207, 405, 409].includes(mkcolResp.status)) {
        throw new Error(`MKCOL ${mkcolResp.status} ${mkcolResp.statusText}`);
      }
    } catch (e) {
      if (e.message && (e.message.includes('405') || e.message.includes('409'))) {
        // 目录已存在，忽略
      } else {
        bgLog('WARN', `[webdav] 创建目录 ${currentPath} 时出错: ${e.message}`);
      }
    }
  }
}

async function saveToWebDAV(postData, config) {
  const { webdavUrl, webdavUsername, webdavPassword, webdavPath } = config;
  if (!webdavUrl || !webdavUsername || !webdavPassword) {
    return { success: false, error: 'WebDAV 配置不完整' };
  }

  const baseUrl = webdavUrl.replace(/\/$/, '');
  const savePath = webdavPath || '/Discourse收集箱';
  const auth = webdavAuthHeader(webdavUsername, webdavPassword);

  try {
    // 确保目录存在
    await webdavEnsureDirectory(baseUrl, savePath, webdavUsername, webdavPassword);

    // 生成文件名（使用标题，清理非法字符）
    const safeTitle = sanitizeFilename(postData.title || '未命名', 100);
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').substring(0, 19);
    const fileName = `${safeTitle}_${timestamp}.md`;
    const filePath = savePath + '/' + fileName;

    // 构建 Markdown 内容
    let content = `# ${postData.title}\n\n`;
    if (postData.author) content += `> 作者: ${postData.author}\n`;
    if (postData.url) content += `> 链接: ${postData.url}\n`;
    if (postData.category) content += `> 分类: ${postData.category}\n`;
    content += `> 保存时间: ${new Date().toLocaleString()}\n\n---\n\n`;
    content += postData.content || '';

    // 上传文件
    const fileUrl = baseUrl + filePath;
    const response = await fetch(fileUrl, {
      method: 'PUT',
      headers: {
        'Authorization': auth,
        'Content-Type': 'text/markdown; charset=utf-8'
      },
      body: new TextEncoder().encode(content)
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    bgLog('INFO', `[webdav] 文件已保存: ${filePath}`);
    return { success: true, message: `已保存到 WebDAV: ${filePath}`, path: filePath };
  } catch (error) {
    bgLog('ERROR', `[webdav] 保存失败: ${error.message}`);
    return { success: false, error: error.message };
  }
}

async function testWebDAVConnection(config) {
  const { webdavUrl, webdavUsername, webdavPassword, webdavPath } = config;
  if (!webdavUrl) return { success: false, error: 'WebDAV URL 未填写' };
  if (!webdavUsername) return { success: false, error: '用户名未填写' };
  if (!webdavPassword) return { success: false, error: '密码未填写' };

  const baseUrl = webdavUrl.replace(/\/$/, '');
  const auth = webdavAuthHeader(webdavUsername, webdavPassword);

  try {
    // 测试连接：PROPFIND 根目录
    const response = await fetch(baseUrl + '/', {
      method: 'PROPFIND',
      headers: {
        'Authorization': auth,
        'Depth': '0'
      }
    });

    if (response.status === 401) {
      return { success: false, error: '认证失败，请检查用户名和密码' };
    }
    if (response.status === 404) {
      return { success: false, error: 'WebDAV 地址不存在（404）' };
    }
    if (!response.ok && response.status !== 207) {
      return { success: false, error: `连接失败: HTTP ${response.status}` };
    }

    // 尝试创建目标目录
    const savePath = webdavPath || '/Discourse收集箱';
    await webdavEnsureDirectory(baseUrl, savePath, webdavUsername, webdavPassword);

    return { success: true, message: `WebDAV 连接成功！目录 ${savePath} 已就绪` };
  } catch (error) {
    bgLog('ERROR', `[webdav] 测试连接失败: ${error.message}`);
    return { success: false, error: '连接失败: ' + error.message };
  }
}

// ==================== 百度网盘 ====================

// V1.1.5: 安全解析 JSON，防止空响应或非 JSON 内容导致崩溃
async function safeParseJson(response, context = 'API') {
  const text = await response.text();
  if (!text || !text.trim()) {
    throw new Error(`${context} 返回空响应，HTTP ${response.status} ${response.statusText}`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`${context} 返回非 JSON 内容，HTTP ${response.status}，body: ${text.slice(0, 200)}`);
  }
}

const BAIDU_OAUTH = {
  appKey: 'IGnQAQKyA1T2WblSYNlpCb3oTbeVorO1',
  secretKey: 'ppH8ptFNWUUId5wkxGSIknxTqHtJAbLW',
  deviceAuthUrl: 'https://openapi.baidu.com/oauth/2.0/device/code',
  authorizeUrl: 'https://openapi.baidu.com/oauth/2.0/authorize',
  tokenUrl: 'https://openapi.baidu.com/oauth/2.0/token',
  devicePageUrl: 'https://openapi.baidu.com/device',
  scope: 'basic,netdisk'
};

// V1.1.2: 百度 OAuth 设备码授权流程（解决 redirect_uri_mismatch 问题）
// 不再依赖 chrome.identity.getRedirectURL()，改用设备码轮询方式
async function baiduOAuthAuthorize() {
  // 1. 请求设备码（/device/code 接口用 GET + query params）
  const deviceParams = new URLSearchParams({
    client_id: BAIDU_OAUTH.appKey,
    scope: BAIDU_OAUTH.scope,
    response_type: 'device_code'
  });

  const deviceResp = await fetch(`${BAIDU_OAUTH.deviceAuthUrl}?${deviceParams.toString()}`);
  if (!deviceResp.ok) {
    const text = await deviceResp.text();
    throw new Error(`获取设备码失败: HTTP ${deviceResp.status} - ${text}`);
  }
  const deviceData = await safeParseJson(deviceResp, '百度获取设备码');

  if (deviceData.error) {
    throw new Error(deviceData.error_description || deviceData.error);
  }

  const { device_code, user_code, verification_url, expires_in, interval } = deviceData;
  const pollInterval = (interval || 5) * 1000; // 转毫秒

  console.log('[Discourse Saver→百度] 设备码:', user_code, '验证页:', verification_url || BAIDU_OAUTH.devicePageUrl);

  // 2. 通知 options 页面显示授权码（扩展内展示，用户自行点击链接打开验证页）
  const verifyUrl = verification_url || BAIDU_OAUTH.devicePageUrl;
  chrome.runtime.sendMessage({
    action: 'baiduDeviceCode',
    userCode: user_code,
    expiresIn: expires_in,
    verifyUrl: verifyUrl
  }).catch(() => {}); // options 页面可能未打开，忽略错误

  // 4. 轮询等待用户授权
  const maxWait = (expires_in || 900) * 1000;
  const startTime = Date.now();

  while (Date.now() - startTime < maxWait) {
    await new Promise(r => setTimeout(r, pollInterval));

    const tokenParams = new URLSearchParams({
      grant_type: 'device_token',
      code: device_code,
      client_id: BAIDU_OAUTH.appKey,
      client_secret: BAIDU_OAUTH.secretKey
    });

    try {
      // V1.1.5: 百度 token 接口要求 POST + form body，GET 会返回空导致 JSON 解析失败
      const tokenResp = await fetch(BAIDU_OAUTH.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: tokenParams.toString()
      });

      // V1.1.5: 百度在 authorization_pending 时返回 HTTP 400 + JSON body
      // 必须先解析 JSON 判断错误类型，不能直接 continue 跳过
      let tokenData;
      try {
        tokenData = await safeParseJson(tokenResp, '百度设备码轮询token');
      } catch (e) {
        // 真正的非 JSON 错误（如网关错误）
        if (tokenResp.status >= 500) {
          console.warn('[Discourse Saver→百度] 轮询服务端错误:', tokenResp.status);
          continue;
        }
        throw e;
      }

      if (tokenData.error) {
        if (tokenData.error === 'authorization_pending') {
          // 用户还未授权，继续等待
          continue;
        }
        if (tokenData.error === 'slow_down') {
          // 请求过快，延长间隔
          await new Promise(r => setTimeout(r, pollInterval));
          continue;
        }
        if (tokenData.error === 'expired_token') {
          throw new Error('授权码已过期，请重新授权');
        }
        if (tokenData.error === 'denied') {
          throw new Error('用户拒绝了授权');
        }
        // V1.1.5: 其他错误（如 invalid_grant）也要抛出，不能静默 continue
        throw new Error(`百度返回错误: ${tokenData.error} - ${tokenData.error_description || '未知错误'}`);
      }

      // V1.1.5: 检查必要字段是否存在
      if (!tokenData.access_token) {
        console.warn('[Discourse Saver→百度] 轮询响应缺少 access_token:', JSON.stringify(tokenData).slice(0, 200));
        continue;
      }

      // 授权成功，返回 token 信息
      bgLog('INFO', '[baidu] 轮询成功，获取到 access_token');
      return {
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token,
        expiresAt: Date.now() + tokenData.expires_in * 1000,
        scope: tokenData.scope
      };
    } catch (e) {
      // V1.1.5: 过期/拒绝/百度错误 必须抛出，不能静默 continue
      if (e.message.includes('过期') || e.message.includes('拒绝') || e.message.includes('百度返回错误')) throw e;
      console.warn('[Discourse Saver→百度] 轮询异常:', e.message);
      continue;
    }
  }

  throw new Error('授权超时，请重新尝试');
}

// 用 code 换取 access_token
async function baiduExchangeToken(code) {
  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    code: code,
    client_id: BAIDU_OAUTH.appKey,
    client_secret: BAIDU_OAUTH.secretKey,
    redirect_uri: BAIDU_OAUTH.redirectUri
  });

  // V1.1.5: 百度 token 接口要求 POST + form body
  const response = await fetch(BAIDU_OAUTH.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body: params.toString()
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${response.statusText}`);
  const data = await safeParseJson(response, '百度授权码换token');

  if (data.error) {
    throw new Error(data.error_description || data.error);
  }

  // 存储 token 信息
  const tokenInfo = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + data.expires_in * 1000,
    scope: data.scope
  };

  await new Promise((resolve) => {
    chrome.storage.sync.set({ baiduTokenInfo: tokenInfo }, resolve);
  });

  return tokenInfo;
}

// 刷新 access_token
async function baiduRefreshToken(refreshToken) {
  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: BAIDU_OAUTH.appKey,
    client_secret: BAIDU_OAUTH.secretKey
  });

  // V1.1.5: 百度 token 接口要求 POST + form body
  const response = await fetch(BAIDU_OAUTH.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body: params.toString()
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`刷新 token 失败: HTTP ${response.status} - ${text}`);
  }
  const data = await safeParseJson(response, '百度刷新token');

  if (data.error) {
    throw new Error(data.error_description || data.error);
  }

  const tokenInfo = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken,
    expiresAt: Date.now() + data.expires_in * 1000,
    scope: data.scope
  };

  await new Promise((resolve) => {
    chrome.storage.sync.set({ baiduTokenInfo: tokenInfo }, resolve);
  });

  return tokenInfo;
}

// 获取有效的 access_token（自动刷新）
async function getBaiduAccessToken() {
  const result = await new Promise((resolve) => {
    chrome.storage.sync.get('baiduTokenInfo', resolve);
  });

  const tokenInfo = result.baiduTokenInfo;
  if (!tokenInfo || !tokenInfo.accessToken) {
    throw new Error('未授权，请先登录百度网盘');
  }

  // token 过期前 5 分钟自动刷新
  if (Date.now() + 5 * 60 * 1000 >= tokenInfo.expiresAt) {
    bgLog('INFO', '[baidu] access_token 即将过期，自动刷新');
    return baiduRefreshToken(tokenInfo.refreshToken);
  }

  return tokenInfo;
}

// 百度网盘：获取用户信息
async function baiduGetQuota(accessToken) {
  const response = await fetch(
    `https://pcs.baidu.com/rest/2.0/pcs/quota?method=info&access_token=${accessToken}`
  );
  const data = await safeParseJson(response, '百度获取配额');
  if (data.error_code) {
    throw new Error(data.error_msg || '获取配额失败');
  }
  return data;
}

// 百度网盘：创建目录
async function baiduCreateDir(accessToken, path) {
  const response = await fetch(
    `https://pcs.baidu.com/rest/2.0/pcs/file?method=mkdir&access_token=${accessToken}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `path=${encodeURIComponent(path)}`
    }
  );
  const data = await safeParseJson(response, '百度创建目录');
  if (data.error_code && data.error_code !== 31061) {
    // 31061 = 文件已存在（目录已存在）
    throw new Error(data.error_msg || '创建目录失败');
  }
  return data;
}

// 百度网盘：确保目录存在（逐级创建）
async function baiduEnsureDir(accessToken, path) {
  const segments = path.split('/').filter(Boolean);
  let currentPath = '';
  for (const seg of segments) {
    currentPath += '/' + seg;
    try {
      await baiduCreateDir(accessToken, currentPath);
    } catch (e) {
      // 目录可能已存在，继续
      if (!e.message.includes('已存在')) {
        bgLog('WARN', `[baidu] 创建目录 ${currentPath} 时出错: ${e.message}`);
      }
    }
  }
}

// 百度网盘：上传文件（分片上传简化版 - 小文件直接上传）
async function baiduUploadFile(accessToken, localPath, remotePath, fileData) {
  // 1. 预上传（rapidupload 或创建空文件）
  const fileSize = fileData.byteLength || fileData.length;

  // 2. 分片上传（简化：小文件单片上传）
  const sliceMd5 = await computeSliceMd5(fileData);
  const fileMd5 = await computeFileMd5(fileData);
  const sliceSize = fileSize;

  // 上传分片
  const uploadUrl = `https://d.pcs.baidu.com/rest/2.0/pcs/superfile2?method=upload&access_token=${accessToken}&type=tmpfile&path=${encodeURIComponent(remotePath)}`;

  const response = await fetch(uploadUrl, {
    method: 'POST',
    body: fileData
  });

  const data = await safeParseJson(response, '百度上传分片');
  if (data.error_code) {
    throw new Error(data.error_msg || '上传分片失败');
  }

  const blockList = [data.md5];

  // 3. 创建文件（合并分片）
  const createUrl = `https://pcs.baidu.com/rest/2.0/pcs/file?method=createsuperfile&access_token=${accessToken}&path=${encodeURIComponent(remotePath)}`;

  const createResponse = await fetch(createUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `param=${encodeURIComponent(JSON.stringify({ blocklist: blockList }))}`
  });

  const createData = await safeParseJson(createResponse, '百度创建文件');
  if (createData.error_code) {
    throw new Error(createData.error_msg || '创建文件失败');
  }

  return createData;
}

// 计算分片 MD5（简化版：小文件直接用文件 MD5）
async function computeSliceMd5(data) {
  // crypto.subtle 不支持 MD5，用简单 hash 代替
  const buffer = data instanceof ArrayBuffer ? data : new TextEncoder().encode(data);
  return simpleHash(buffer);
}

async function computeFileMd5(data) {
  return simpleHash(data instanceof ArrayBuffer ? data : new TextEncoder().encode(data));
}

// 简单 hash（百度网盘实际校验不严格，用简单 hash 即可）
function simpleHash(buffer) {
  let hash = 0;
  const bytes = buffer instanceof ArrayBuffer ? new Uint8Array(buffer) : buffer;
  for (let i = 0; i < bytes.length; i++) {
    hash = ((hash << 5) - hash + bytes[i]) | 0;
  }
  return Math.abs(hash).toString(16).padStart(8, '0').repeat(4).substring(0, 32);
}

// 百度网盘：保存帖子
async function saveToBaidu(postData, config) {
  try {
    const tokenInfo = await getBaiduAccessToken();
    const accessToken = tokenInfo.accessToken;

    // 构建保存路径
    const appFolder = config.baiduAppFolder || '/apps/ob-sync';
    const vaultFolder = config.baiduVaultFolder || 'Discourse收集箱';
    const basePath = `${appFolder}/${vaultFolder}`;

    // 自动分文件夹
    let savePath = basePath;
    if (config.baiduAutoFolder && postData.url) {
      try {
        const domain = new URL(postData.url).hostname;
        const folderName = domain.split('.')[0].replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, '');
        if (folderName) {
          savePath = basePath + '/' + folderName;
        }
      } catch (e) {
        // URL 解析失败，使用默认路径
      }
    }

    // 确保目录存在
    await baiduEnsureDir(accessToken, savePath);

    // 生成文件名
    const safeTitle = sanitizeFilename(postData.title || '未命名', 100);
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').substring(0, 19);
    const fileName = `${safeTitle}_${timestamp}.md`;
    const remotePath = `${savePath}/${fileName}`;

    // 构建 Markdown 内容
    let content = `# ${postData.title}\n\n`;
    if (postData.author) content += `> 作者: ${postData.author}\n`;
    if (postData.url) content += `> 链接: ${postData.url}\n`;
    if (postData.category) content += `> 分类: ${postData.category}\n`;
    content += `> 保存时间: ${new Date().toLocaleString()}\n\n---\n\n`;
    content += postData.content || '';

    // 上传文件
    const fileData = new TextEncoder().encode(content);
    await baiduUploadFile(accessToken, fileName, remotePath, fileData);

    bgLog('INFO', `[baidu] 文件已保存: ${remotePath}`);
    return { success: true, message: `已保存到百度网盘: ${remotePath}`, path: remotePath };
  } catch (error) {
    bgLog('ERROR', `[baidu] 保存失败: ${error.message}`);
    return { success: false, error: error.message };
  }
}

// 测试百度网盘连接
async function testBaiduConnection() {
  try {
    const tokenInfo = await getBaiduAccessToken();
    const quota = await baiduGetQuota(tokenInfo.accessToken);
    const usedGB = (quota.used / (1024 * 1024 * 1024)).toFixed(2);
    const totalGB = (quota.quota / (1024 * 1024 * 1024)).toFixed(2);
    return {
      success: true,
      message: `连接成功！已用 ${usedGB}GB / 总共 ${totalGB}GB`
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

console.log('[Discourse Saver] Background script 已加载 (V1.1.5)');
