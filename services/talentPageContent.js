// What a talent page may contain: the default page, its validation and its images. Pure: no database.
// The contract is Evarmedia/stechad-talent-hub#148. Fields added there are optional and stay absent when not sent.
const THEMES = Object.freeze(['clean', 'editorial', 'bold', 'warm', 'dark']);
const DEFAULT_ACCENT = Object.freeze({ clean: '#2563eb', editorial: '#b4532a', bold: '#059669', warm: '#b45309', dark: '#2dd4bf' });
const LIMITS = Object.freeze({ sections: 30, title: 200, body: 5000, items: 12, itemTitle: 120, itemText: 600, blocks: 200, inlines: 1000, palette: 8, rows: 6, elements: 40, elementText: 2000 });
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

// A check takes (value, label, parent, brands) and returns the value to store, or throws. `brands` holds
// the ids of the page's own colours. Checks also see missing values: a required one refuses undefined, and
// a field whose check returns undefined is left out.
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const optional = (check) => (value, ...rest) => (value === undefined ? undefined : check(value, ...rest));
const oneOf = (values) => (value, label) => { if (!values.includes(value)) throw invalid(`${label} must be one of: ${values.join(', ')}`); return value; };
const boolean = (value, label) => { if (typeof value !== 'boolean') throw invalid(`${label} must be true or false`); return value; };
const matching = (pattern, hint) => (value, label) => { if (typeof value !== 'string' || !pattern.test(value)) throw invalid(`${label} ${hint}`); return value; };
const shape = (fields) => (value, label, parent, brands) => {
  if (!isRecord(value)) throw invalid(`${label} is invalid`);
  if (Object.keys(value).some((key) => !Object.hasOwn(fields, key))) throw invalid(`${label} has fields it doesn't use`);
  return Object.fromEntries(Object.entries(fields)
    .map(([key, check]) => [key, check(value[key], `${label} ${key.replaceAll('_', ' ')}`, value, brands)])
    .filter(([, checked]) => checked !== undefined));
};
const list = (check, min = 0, max = Infinity) => (value, label, parent, brands) => {
  if (!Array.isArray(value) || value.length < min || value.length > max) throw invalid(`${label} must be a list of ${max === Infinity ? `at least ${min}` : `${min} to ${max}`}`);
  return value.map((entry, index) => check(entry, `${label.replace(/s$/, '')} ${index + 1}`, value, brands));
};
// Picks the check named by the value's own `key` field, such as its type.
const variant = (key, checks) => (value, label, ...rest) => {
  if (!isRecord(value) || typeof value[key] !== 'string' || !Object.hasOwn(checks, value[key])) throw invalid(`${label} has an unknown ${key}`);
  return checks[value[key]](value, label, ...rest);
};
const asSent = (value) => value;

const line = (max) => (value, label) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f]/.test(value)) throw invalid(`${label} is required (at most ${max} characters, one line)`);
  return value.trim();
};
const shortId = matching(/^[a-z0-9-]{1,40}$/, 'must be a short id');
const text = (max) => (value, label) => {
  if (typeof value !== 'string' || value.length > max) throw invalid(`${label} must be text of at most ${max} characters`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) throw invalid(`${label} contains characters that can't be shown`);
  return value;
};
// Links may only be web or email links, and no longer than the text they could be typed in.
const link = (value) => {
  if (typeof value === 'string' && value.length > LIMITS.body) throw fail(400, 'TALENT_PAGE_LINK_INVALID', `Links can be at most ${LIMITS.body} characters`);
  if (typeof value !== 'string' || !/^(https?:\/\/[^\s]+|mailto:[^\s@]+@[^\s@]+)$/i.test(value) || /[\u0000-\u001f]/.test(value)) throw fail(400, 'TALENT_PAGE_LINK_INVALID', 'Links must start with https://, http:// or mailto:');
  return value;
};
// Not URL.canParse: in Node 22 it starts refusing domains with accented letters once it has run a few thousand times.
const parses = (value) => { try { return Boolean(new URL(value)); } catch { return false; } };
const webLink = (value) => {
  if (!/^https?:/i.test(link(value)) || !parses(value)) throw fail(400, 'TALENT_PAGE_LINK_INVALID', 'This link must be a web address starting with https:// or http://');
  return value;
};
// A video is a link to one YouTube or Vimeo video, recognised by its host; a new video section has none yet.
const YOUTUBE = /^\/(?:embed|shorts|live)\/[\w-]{11}\/?$/;
const VIMEO = /^\/(?:(?:channels\/[\w-]+|groups\/[\w-]+\/videos)\/)?\d+(?:\/[\da-f]+)?\/?$/;
const VIDEO_HOSTS = {
  'youtube.com': (url) => YOUTUBE.test(url.pathname) || (url.pathname === '/watch' && /^[\w-]{11}$/.test(url.searchParams.get('v') || '')),
  'youtube-nocookie.com': (url) => YOUTUBE.test(url.pathname), 'youtu.be': (url) => /^\/[\w-]{11}\/?$/.test(url.pathname),
  'vimeo.com': (url) => VIMEO.test(url.pathname), 'player.vimeo.com': (url) => /^\/video\/\d+\/?$/.test(url.pathname),
};
const videoUrl = (value, label) => {
  if (value == null || value === '') return '';
  const url = new URL(webLink(value));
  const host = url.hostname.replace(/^(?:www|m)\./, '');
  if (!Object.hasOwn(VIDEO_HOSTS, host) || !VIDEO_HOSTS[host](url)) throw invalid(`${label} must be a link to a YouTube or Vimeo video`);
  return value;
};
// Plain body text is a small markdown subset rendered without HTML.
const markdown = (max) => (value, label) => {
  if (value == null) return '';
  for (const [, url] of text(max)(value, label).matchAll(/\[[^\]]*\]\(([^)\s]*)\)/g)) link(url);
  return value;
};
const hex = (value, label) => matching(/^#[0-9a-f]{6}$/i, 'must be a colour like #2563eb')(value, label).toLowerCase();
const color = (value, label, parent, brands) => {
  if (COLORS.includes(value)) return value;
  if (typeof value !== 'string' || !value.startsWith('brand:')) return hex(value, label);
  if (!brands.has(value.slice('brand:'.length))) throw invalid(`${label} uses a brand colour that isn't in the palette`);
  return value;
};
const requiredImage = (value, label) => { if (!isUUID(value)) throw invalid(`${label} is an unknown image`); return value; };
const image = (value, label) => (value == null ? null : requiredImage(value, label));
const whole = (min, max) => (value, label) => { if (!Number.isInteger(value) || value < min || value > max) throw invalid(`${label} must be a whole number from ${min} to ${max}`); return value; };
const shortText = (max) => (value, label) => { if (/[\t\n\r]/.test(text(max)(value, label))) throw invalid(`${label} must be one line`); return value; };
// A shape whose every field may be left out.
const allOptional = (fields) => Object.fromEntries(Object.entries(fields).map(([key, check]) => [key, optional(check)]));
const options = (fields) => optional(shape(allOptional(fields)));

// Rich text is a strict subset of Tiptap JSON. Like Tiptap's own output, no text or container is empty.
const plainMark = shape({ type: asSent });
const colorMark = shape({ type: asSent, attrs: shape({ color }) });
const TITLE_MARKS = { bold: plainMark, italic: plainMark, underline: plainMark, strike: plainMark, color: colorMark, highlight: colorMark };
const BODY_MARKS = { ...TITLE_MARKS, link: shape({ type: asSent, attrs: shape({ href: link }) }) };
const textNode = (marks) => shape({
  type: asSent,
  text: (value, label) => { if (value === '') throw invalid(`${label} is empty`); return text(LIMITS.body)(value, label); },
  marks: optional((value, label, ...rest) => {
    const checked = list(variant('type', marks))(value, label, ...rest);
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
const richText = (check) => (value, label, ...rest) => {
  const checked = check(value, label, ...rest);
  const paragraphs = paragraphsOf(checked);
  // Lists count as blocks, and so does every paragraph inside them.
  if (paragraphs.length + checked.content.filter((block) => block.type !== 'paragraph').length > LIMITS.blocks) throw invalid(`${label} has more than ${LIMITS.blocks} paragraphs and lists`);
  if (paragraphs.reduce((total, block) => total + (block.content?.length || 0), 0) > LIMITS.inlines) throw invalid(`${label} has more than ${LIMITS.inlines} differently styled pieces`);
  return checked;
};
// A field and its optional rich twin. When the rich one is sent, the plain one is derived from it.
const withRich = (name, plain, rich, derived = plain) => ({
  [name]: (value, label, parent, brands) => (parent[`${name}_rich`] === undefined ? plain(value, label) : derived(plainText(rich(parent[`${name}_rich`], label, parent, brands)), label)),
  [`${name}_rich`]: optional(rich),
});
const title = (max) => withRich('title', line(max), richText(titleDoc));
const longText = (name, max) => withRich(name, markdown(max), richText(bodyDoc), text(max));
const filled = (check) => (value, label) => { const checked = check(value, label); if (!checked.trim()) throw invalid(`${label} is required`); return checked; };

const heading = title(LIMITS.title);
const body = longText('body', LIMITS.body);
const itemTitle = title(LIMITS.itemTitle);
const itemText = { ...itemTitle, ...longText('text', LIMITS.itemText) };
const items = list(shape(itemText), 1, LIMITS.items);
// The newer types may be empty: they start without samples, and pictures have to be chosen first.
const newItems = (fields) => list(shape(fields), 0, LIMITS.items);
const quote = withRich('text', filled(markdown(LIMITS.itemText)), richText(bodyDoc), filled(text(LIMITS.itemText)));

// Styles: anything left out is drawn as the theme draws it.
const radius = oneOf(['square', 'soft', 'round']);
const focal = optional(shape({ x: whole(0, 100), y: whole(0, 100) }));
const spacing = oneOf(['none', 'compact', 'normal', 'roomy']);
const animation = oneOf(['none', 'fade', 'slide']);
const styleWith = (phoneHidden) => options({
  background: variant('kind', {
    color: shape({ kind: asSent, color }),
    gradient: shape({ kind: asSent, from: color, to: color, angle: oneOf([0, 45, 90, 135, 180, 225, 270, 315]) }),
    image: shape({ kind: asSent, image_file_id: requiredImage, overlay: color, overlay_opacity: whole(0, 90), focal }),
  }),
  text_color: color, spacing, width: oneOf(['narrow', 'normal', 'wide', 'full']), divider: oneOf(['none', 'line', 'slant', 'curve']),
  animation, phone: options({ size: oneOf(SIZES), align: oneOf(ALIGNS), spacing, hidden: phoneHidden }),
});
const style = styleWith(boolean);
const signupStyle = styleWith((value, label) => { if (value !== false) throw invalid(`${label} must be false: the sign-up section is always shown`); return value; });
const image_style = options({ shape: oneOf(['landscape', 'square', 'portrait', 'wide']), radius, focal, alt: shortText(200) });
const button = { label: line(60), variant: oneOf(['filled', 'outline', 'text']), color, shape: radius };
const buttons = options({ primary: options(button), secondary: options({ ...button, hidden: boolean }) });
const box = { background: color, text_color: color, border: oneOf(['none', 'line', 'strong']), border_color: color, shadow: oneOf(['none', 'soft', 'strong']), radius };
const cards = options({ ...box, columns: oneOf([1, 2, 3, 4]) });
const form = options({ background: color, text_color: color, border_color: color, radius, button_color: color, button_shape: radius });

// A blank section is built by its editor: rows of columns holding elements. Unfinished elements are kept
// here and left out by the public page.
const align = optional(oneOf(ALIGNS));
const emptyLine = (max) => (value, label) => shortText(max)(value ?? '', label).trim();
// A bare address: nothing that could add recipients, a subject or a body to a mailto link.
const email = matching(/^(?=.{1,254}$)[\w.+'-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i, 'must be one email address, like hello@example.com');
const target = variant('kind', {
  section: shape({ kind: asSent, section_id: shortId }), url: shape({ kind: asSent, href: webLink }), email: shape({ kind: asSent, address: email }),
});
const ELEMENT_FIELDS = {
  heading: { ...withRich('title', emptyLine(LIMITS.title), richText(titleDoc)), level: optional(oneOf(['large', 'small'])) },
  text: longText('text', LIMITS.elementText),
  picture: { image_file_id: image, image_style, align },
  button: { ...allOptional(button), align, target: optional(target) },
  video: { video_url: videoUrl, image_file_id: image, image_style, title: optional(line(120)) },
  icon: { icon: shortId, ...allOptional({ size: oneOf(SIZES), color, shape: radius, background: color }), align },
  divider: { ...allOptional({ color, weight: oneOf(['thin', 'thick']), width: oneOf(['full', 'short']) }), align },
  spacer: { size: oneOf(['s', 'm', 'l', 'xl']) },
};
const byType = (types, common) => variant('type', Object.fromEntries(Object.entries(types).map(([type, fields]) => [type, shape({ ...common, type: asSent, ...fields })])));
const element = byType(ELEMENT_FIELDS, { id: shortId, phone_hidden: optional(boolean) });
const column = shape({ id: shortId, box: options(box), elements: list(element, 0, LIMITS.elements) });
const LAYOUT_COLUMNS = { one: 1, two: 2, wide_narrow: 2, narrow_wide: 2, three: 3, four: 4 };
const row = shape({
  id: shortId, layout: oneOf(Object.keys(LAYOUT_COLUMNS)),
  ...allOptional({ gap: oneOf(['none', 'small', 'normal', 'large']), align: oneOf(['top', 'middle', 'bottom']), phone: oneOf(['right_first', 'side_by_side']) }),
  columns: (value, label, parent, brands) => {
    const count = LAYOUT_COLUMNS[parent.layout];
    if (!Array.isArray(value) || value.length !== count) throw invalid(`${label} must match its layout, which has ${count}`);
    return list(column)(value, label, parent, brands);
  },
});
const repeats = (entries) => new Set(entries.map(({ id }) => id)).size !== entries.length;
const rows = (value, label, ...rest) => {
  const checked = list(row, 0, LIMITS.rows)(value, label, ...rest);
  const columns = checked.flatMap((entry) => entry.columns);
  const elements = columns.flatMap((entry) => entry.elements);
  if (elements.length > LIMITS.elements) throw invalid(`${label} hold more than ${LIMITS.elements} elements`);
  if (repeats([...checked, ...columns, ...elements])) throw invalid(`${label}, columns and elements each need their own id`);
  return checked;
};

// Which fields each section type has; hero and signup appear exactly once and signup is always shown.
const SECTION_FIELDS = {
  hero: { ...heading, ...body, image_file_id: image, image_style, buttons }, about: { ...heading, ...body }, why: { ...heading, items, cards }, roles: heading,
  how: { ...heading, items, cards }, faq: { ...heading, items, cards },
  text_image: { ...heading, ...body, image_file_id: image, image_side: (value, label) => oneOf(['left', 'right'])(value ?? 'right', label), image_style },
  signup: { ...heading, ...body, enabled: (value, label) => boolean(value, label) || true, style: signupStyle, form },
  stats: { ...heading, items: newItems(itemText), cards },
  testimonials: { ...heading, items: newItems({ ...itemTitle, ...quote, role: optional(shortText(120)), image_file_id: optional(image) }), cards },
  logos: { ...heading, items: newItems({ ...itemTitle, image_file_id: requiredImage, url: optional(webLink) }), cards },
  gallery: { ...heading, items: newItems({ ...itemTitle, image_file_id: requiredImage }), cards },
  video: { ...heading, ...body, video_url: videoUrl, image_file_id: image, image_style },
  cta: { ...heading, ...body, buttons },
  // The name is the editor's own label; publicView leaves it out.
  blank: { name: optional(line(60)), rows },
};
const section = byType(SECTION_FIELDS, { id: shortId, enabled: boolean, style });
// Font keys name a role, so the family behind one can change.
const font = oneOf(['inter', 'montserrat', 'serif', 'friendly', 'condensed', 'technical']);
const page = shape({
  theme: oneOf(THEMES), accent: hex, logo_file_id: image, sections: list(section, 2, LIMITS.sections),
  palette: optional(list(shape({ id: shortId, name: line(40), color: hex }), 0, LIMITS.palette)),
  page_style: options({ heading_font: font, body_font: font, base_size: oneOf(['s', 'm', 'l']), radius, animation }),
});

function validateContent(input) {
  const content = page(input, 'Page', null, new Set(Array.isArray(input?.palette) ? input.palette.map((entry) => entry?.id) : []));
  if (repeats(content.sections)) throw invalid('Every section needs its own id');
  if (repeats(content.palette || [])) throw invalid('Every brand colour needs its own id');
  for (const type of ['hero', 'signup']) if (content.sections.filter((entry) => entry.type === type).length !== 1) throw invalid(`A page has exactly one ${type === 'hero' ? 'Hero' : 'Sign-up'} section`);
  return content;
}
// Images can sit at any depth: the logo, a section, its background, an item or an element.
const FILE_KEYS = Object.freeze({ logo_file_id: 'logo_url', image_file_id: 'image_url' });
const isFileKey = (key) => Object.hasOwn(FILE_KEYS, key);
const fileIds = (value) => (value && typeof value === 'object' ? Object.entries(value).flatMap(([key, child]) => (isFileKey(key) ? [child].filter(Boolean) : fileIds(child))) : []);
// The same content for the public: every file id becomes an address made by `urlFor`.
function withImageUrls(value, urlFor) {
  if (Array.isArray(value)) return value.map((entry) => withImageUrls(entry, urlFor));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => (isFileKey(key) ? [FILE_KEYS[key], child ? urlFor(child) : null] : [key, withImageUrls(child, urlFor)])));
}

module.exports = { THEMES, fail, isUUID, defaultContent, validateContent, fileIds, withImageUrls };
