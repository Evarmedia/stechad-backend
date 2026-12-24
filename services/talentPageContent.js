// What a talent page may contain: the default page, its validation and its images. Pure: no database.
// The contract is Evarmedia/stechad-talent-hub#148. Fields added there are optional and stay absent when not sent.
const THEMES = Object.freeze(['clean', 'editorial', 'bold', 'warm', 'dark']);
const DEFAULT_ACCENT = Object.freeze({ clean: '#2563eb', editorial: '#b4532a', bold: '#059669', warm: '#b45309', dark: '#2dd4bf' });
const LIMITS = Object.freeze({ sections: 30, title: 200, body: 5000, items: 12, itemTitle: 120, itemText: 600, blocks: 200, inlines: 1000 });
const COLORS = Object.freeze(['accent', 'on_accent', 'ink', 'muted', 'bg', 'surface', 'line']);
const SIZES = Object.freeze(['s', 'm', 'l', 'xl', '2xl']);
const ALIGNS = Object.freeze(['left', 'center', 'right']);
const fail = (status, code, message = code) => Object.assign(new Error(message), { status, code });
const invalid = (message) => fail(400, 'TALENT_PAGE_INVALID', message);
const isUUID = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

function defaultContent(name) {
  return {
    theme: 'clean', accent: DEFAULT_ACCENT.clean, logo_file_id: null,
    sections: [
      { id: 'hero', type: 'hero', enabled: true, title: `Work with ${name}`, body: `Join ${name}'s talent pool to hear first when work that fits your skills opens up.`, image_file_id: null },
      { id: 'about', type: 'about', enabled: true, title: 'About us', body: `${name} works with skilled people on projects of every size. Join our talent pool and we'll contact you when work fits your skills.` },
      { id: 'why', type: 'why', enabled: true, title: 'Why work with us', items: [{ title: 'Clear briefs', text: 'Every piece of work starts with a written brief and a named contact.' }, { title: 'Fair terms', text: 'Pay and timelines are agreed before any work starts.' }, { title: 'Flexible work', text: 'Remote, hybrid or on-site, agreed for each piece of work.' }] },
      { id: 'roles', type: 'roles', enabled: true, title: 'Open roles' },
      { id: 'how', type: 'how', enabled: true, title: 'How it works', items: [{ title: 'Sign up', text: 'Tell us your main skill and where you are. A CV helps but is optional.' }, { title: 'We review', text: `${name} looks at every profile.` }, { title: 'Get matched', text: 'When work fits your skills, we contact you.' }] },
      { id: 'faq', type: 'faq', enabled: true, title: 'Questions', items: [{ title: 'Is there a fee to join?', text: 'No. Joining the talent pool is free.' }, { title: 'Who sees my profile?', text: `Only ${name}. Other companies on STECHAD can't see it.` }, { title: 'Can I leave later?', text: 'Yes, from your profile at any time.' }] },
      { id: 'signup', type: 'signup', enabled: true, title: 'Join our talent pool', body: 'It takes two minutes.' },
    ],
  };
}

// A check takes (value, label, parent) and returns the value to store, or throws. It also sees missing
// values: a required one refuses undefined, and a field whose check returns undefined is left out.
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const optional = (check) => (value, ...rest) => (value === undefined ? undefined : check(value, ...rest));
const oneOf = (values) => (value, label) => { if (!values.includes(value)) throw invalid(`${label} must be one of: ${values.join(', ')}`); return value; };
const boolean = (value, label) => { if (typeof value !== 'boolean') throw invalid(`${label} must be true or false`); return value; };
const matching = (pattern, hint) => (value, label) => { if (typeof value !== 'string' || !pattern.test(value)) throw invalid(`${label} ${hint}`); return value; };
const shape = (fields) => (value, label) => {
  if (!isRecord(value)) throw invalid(`${label} is invalid`);
  if (Object.keys(value).some((key) => !Object.hasOwn(fields, key))) throw invalid(`${label} has fields it doesn't use`);
  return Object.fromEntries(Object.entries(fields)
    .map(([key, check]) => [key, check(value[key], `${label} ${key.replaceAll('_', ' ')}`, value)])
    .filter(([, checked]) => checked !== undefined));
};
const list = (check, min = 0, max = Infinity) => (value, label) => {
  if (!Array.isArray(value) || value.length < min || value.length > max) throw invalid(`${label} must be a list of ${max === Infinity ? `at least ${min}` : `${min} to ${max}`}`);
  return value.map((entry, index) => check(entry, `${label.replace(/s$/, '')} ${index + 1}`, value));
};
// Picks the check named by the value's own `key` field, such as its type.
const variant = (key, checks) => (value, label, parent) => {
  if (!isRecord(value) || typeof value[key] !== 'string' || !Object.hasOwn(checks, value[key])) throw invalid(`${label} has an unknown ${key}`);
  return checks[value[key]](value, label, parent);
};
const asSent = (value) => value;

const line = (max) => (value, label) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f]/.test(value)) throw invalid(`${label} is required (at most ${max} characters, one line)`);
  return value.trim();
};
const text = (max) => (value, label) => {
  if (typeof value !== 'string' || value.length > max) throw invalid(`${label} must be text of at most ${max} characters`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) throw invalid(`${label} contains characters that can't be shown`);
  return value;
};
// Links may only be web or email links.
const link = (value) => {
  if (typeof value !== 'string' || !/^(https?:\/\/[^\s]+|mailto:[^\s@]+@[^\s@]+)$/i.test(value) || /[\u0000-\u001f]/.test(value)) throw fail(400, 'TALENT_PAGE_LINK_INVALID', 'Links must start with https://, http:// or mailto:');
  return value;
};
// Plain body text is a small markdown subset rendered without HTML.
const markdown = (max) => (value, label) => {
  if (value == null) return '';
  for (const [, url] of text(max)(value, label).matchAll(/\[[^\]]*\]\(([^)\s]*)\)/g)) link(url);
  return value;
};
const hex = (value, label) => matching(/^#[0-9a-f]{6}$/i, 'must be a colour like #2563eb')(value, label).toLowerCase();
const color = (value, label) => (COLORS.includes(value) ? value : hex(value, label));
const image = (value, label) => { if (value != null && !isUUID(value)) throw invalid(`${label} is an unknown image`); return value ?? null; };

// Rich text is a strict subset of Tiptap JSON. Like Tiptap's own output, no text or container is empty.
const plainMark = shape({ type: asSent });
const colorMark = shape({ type: asSent, attrs: shape({ color }) });
const TITLE_MARKS = { bold: plainMark, italic: plainMark, underline: plainMark, strike: plainMark, color: colorMark, highlight: colorMark };
const BODY_MARKS = { ...TITLE_MARKS, link: shape({ type: asSent, attrs: shape({ href: link }) }) };
const textNode = (marks) => shape({
  type: asSent,
  text: (value, label) => { if (value === '') throw invalid(`${label} is empty`); return text(LIMITS.body)(value, label); },
  marks: optional((value, label) => {
    const checked = list(variant('type', marks))(value, label);
    if (new Set(checked.map((mark) => mark.type)).size !== checked.length) throw invalid(`${label} repeat a type`);
    return checked;
  }),
});
const paragraph = (inlines) => shape({ type: asSent, attrs: optional(shape({ size: optional(oneOf(SIZES)), align: optional(oneOf(ALIGNS)) })), content: optional(list(variant('type', inlines))) });
const doc = (blocks, max) => variant('type', { doc: shape({ type: asSent, content: list(variant('type', blocks), 1, max) }) });
const bodyParagraph = paragraph({ text: textNode(BODY_MARKS), hardBreak: shape({ type: asSent }) });
const bodyList = shape({ type: asSent, content: list(variant('type', { listItem: shape({ type: asSent, content: list(variant('type', { paragraph: bodyParagraph }), 1) }) }), 1) });
const titleDoc = doc({ paragraph: paragraph({ text: textNode(TITLE_MARKS) }) }, 1);
const bodyDoc = doc({ paragraph: bodyParagraph, bulletList: bodyList, orderedList: bodyList }, LIMITS.blocks);

const paragraphsOf = (value) => value.content.flatMap((block) => (block.type === 'paragraph' ? [block] : block.content.flatMap((item) => item.content)));
const plainText = (value) => paragraphsOf(value).map((block) => (block.content || []).map((node) => (node.type === 'text' ? node.text : '\n')).join('')).join('\n');
const richText = (check) => (value, label) => {
  const checked = check(value, label);
  const paragraphs = paragraphsOf(checked);
  // Lists count as blocks, and so does every paragraph inside them.
  if (paragraphs.length + checked.content.filter((block) => block.type !== 'paragraph').length > LIMITS.blocks) throw invalid(`${label} has more than ${LIMITS.blocks} paragraphs and lists`);
  if (paragraphs.reduce((total, block) => total + (block.content?.length || 0), 0) > LIMITS.inlines) throw invalid(`${label} has more than ${LIMITS.inlines} differently styled pieces`);
  return checked;
};
// A field and its optional rich twin. When the rich one is sent, the plain one is derived from it.
const withRich = (name, plain, rich, derived = plain) => ({
  [name]: (value, label, parent) => (parent[`${name}_rich`] === undefined ? plain(value, label) : derived(plainText(rich(parent[`${name}_rich`], label)), label)),
  [`${name}_rich`]: optional(rich),
});
const title = (max) => withRich('title', line(max), richText(titleDoc));
const longText = (name, max) => withRich(name, markdown(max), richText(bodyDoc), text(max));

const heading = title(LIMITS.title);
const body = longText('body', LIMITS.body);
const items = list(shape({ ...title(LIMITS.itemTitle), ...longText('text', LIMITS.itemText) }), 1, LIMITS.items);
// Which fields each section type has; hero and signup appear exactly once and signup is always shown.
const SECTION_FIELDS = {
  hero: { ...heading, ...body, image_file_id: image }, about: { ...heading, ...body }, why: { ...heading, items }, roles: heading,
  how: { ...heading, items }, faq: { ...heading, items },
  text_image: { ...heading, ...body, image_file_id: image, image_side: (value, label) => oneOf(['left', 'right'])(value ?? 'right', label) },
  signup: { ...heading, ...body, enabled: (value, label) => boolean(value, label) || true },
};
const section = variant('type', Object.fromEntries(Object.entries(SECTION_FIELDS).map(([type, fields]) => [type, shape({
  id: matching(/^[a-z0-9-]{1,40}$/, 'must be a short id'), type: asSent, enabled: boolean, ...fields,
})])));
const page = shape({ theme: oneOf(THEMES), accent: hex, logo_file_id: image, sections: list(section, 2, LIMITS.sections) });

function validateContent(input) {
  const content = page(input, 'Page');
  if (new Set(content.sections.map(({ id }) => id)).size !== content.sections.length) throw invalid('Every section needs its own id');
  for (const type of ['hero', 'signup']) if (content.sections.filter((entry) => entry.type === type).length !== 1) throw invalid(`A page has exactly one ${type === 'hero' ? 'Hero' : 'Sign-up'} section`);
  return content;
}
const fileIds = (content) => [content?.logo_file_id, ...(content?.sections || []).map((entry) => entry.image_file_id)].filter(Boolean);

module.exports = { THEMES, fail, isUUID, defaultContent, validateContent, fileIds };
