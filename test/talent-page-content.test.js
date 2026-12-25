const { test } = require('node:test');
const assert = require('node:assert/strict');
const { defaultContent, validateContent, fileIds, withImageUrls } = require('../services/talentPageContent');

const FILE = '6f1c2b8e-1d2a-4c3b-9a8e-0f1e2d3c4b5a';
const base = () => defaultContent('Kora');
const edit = (type, values) => { const content = base(); Object.assign(content.sections.find((section) => section.type === type), values); return content; };
const checked = (type, values) => {
  const once = validateContent(edit(type, values));
  assert.deepEqual(validateContent(once), once, 'validating again changes nothing');
  return once.sections.find((section) => section.type === type);
};
const refused = (content, code = 'TALENT_PAGE_INVALID', message) => assert.throws(() => validateContent(content), { status: 400, code }, message);
const words = (text, ...marks) => ({ type: 'text', text, ...(marks.length ? { marks } : {}) });
const p = (...content) => ({ type: 'paragraph', content });
const doc = (...content) => ({ type: 'doc', content });
const bullets = (...lines) => ({ type: 'bulletList', content: lines.map((line) => ({ type: 'listItem', content: [p(words(line))] })) });

test('pages saved before the styling project validate to exactly what they were', () => {
  const old = base();
  old.logo_file_id = FILE;
  Object.assign(old.sections[1], { enabled: false, body: 'We build **apps**.\n\nWrite to [us](mailto:hello@kora.example.test).' });
  old.sections.push({ id: 'studio', type: 'text_image', enabled: true, title: 'Life here', body: '', image_file_id: FILE, image_side: 'left' });
  assert.deepEqual(validateContent(old), old);
  const sparse = base();
  sparse.accent = '#B4532A'; delete sparse.logo_file_id;
  sparse.sections[0] = { id: 'hero', type: 'hero', enabled: true, title: '  Hi  ' };
  sparse.sections[2].items = [{ title: ' One ' }];
  sparse.sections.at(-1).enabled = false;
  sparse.sections.push({ id: 'studio', type: 'text_image', enabled: true, title: 'Life here' });
  const saved = validateContent(sparse);
  assert.equal(saved.accent, '#b4532a'); assert.equal(saved.logo_file_id, null);
  assert.deepEqual(saved.sections[0], { id: 'hero', type: 'hero', enabled: true, title: 'Hi', body: '', image_file_id: null });
  assert.deepEqual(saved.sections[2].items, [{ title: 'One', text: '' }]);
  assert.equal(saved.sections.find((section) => section.type === 'signup').enabled, true, 'sign-up is always shown');
  assert.deepEqual(saved.sections.at(-1), { id: 'studio', type: 'text_image', enabled: true, title: 'Life here', body: '', image_file_id: null, image_side: 'right' });
  assert.deepEqual(fileIds(old), [FILE, FILE]); assert.deepEqual(fileIds(null), []);
});

test('old rules still hold', () => {
  refused(null); refused([]); refused({ ...base(), theme: 'neon' }); refused({ ...base(), accent: 'red' }); refused({ ...base(), logo_file_id: 'x' });
  refused({ ...base(), sections: base().sections.slice(0, 1) }); refused({ ...base(), sections: [...base().sections, base().sections[1]] }, undefined, 'a repeated id');
  refused({ ...base(), sections: base().sections.filter((section) => section.type !== 'signup') });
  refused(edit('about', { title: ' ' })); refused(edit('about', { title: 'a\nb' })); refused(edit('about', { title: 'a'.repeat(201) }));
  refused(edit('about', { type: ['about'] })); refused(edit('about', { type: 'constructor' })); refused(edit('about', { id: 'No Spaces' })); refused(edit('about', { enabled: 'yes' }));
  refused(edit('about', { body: 'a'.repeat(5001) })); refused(edit('about', { body: '\u0000' }));
  refused(edit('about', { body: '[x](javascript:alert)' }), 'TALENT_PAGE_LINK_INVALID');
  refused(edit('why', { items: [] })); refused(edit('why', { items: Array(13).fill({ title: 'a' }) })); refused(edit('why', { items: [{ title: 'a', text: 'a'.repeat(601) }] }));
});

test('unknown fields are refused at every depth, prototype keys included', () => {
  const sneaky = (json) => JSON.parse(`{"__proto__":{"x":1},${json.slice(1)}`);
  const rich = (value) => edit('about', { body_rich: value });
  for (const add of [(value) => ({ ...value, extra: 1 }), (value) => ({ ...value, constructor: 1 }), (value) => sneaky(JSON.stringify(value))]) {
    refused(add(base()));
    refused({ ...base(), sections: base().sections.map((section) => (section.type === 'about' ? add(section) : section)) });
    refused(edit('why', { items: [add({ title: 'a', text: '' })] }));
    refused(rich(add(doc(p(words('a')))))); refused(rich(doc(add(p(words('a')))))); refused(rich(doc(p(add(words('a'))))));
    refused(rich(doc({ ...p(words('a')), attrs: add({ size: 'm' }) })));
    refused(rich(doc(p(words('a', add({ type: 'bold' })))))); refused(rich(doc(p(words('a', { type: 'color', attrs: add({ color: 'ink' }) })))));
    refused(rich(doc(p(add({ type: 'hardBreak' }))))); refused(rich(doc(add(bullets('a')))));
  }
});

test('rich text is stored as sent and decides the plain field', () => {
  const body_rich = doc(
    { type: 'paragraph', attrs: { size: 'xl', align: 'center' }, content: [words('We build ', { type: 'bold' }, { type: 'italic' }), words('apps', { type: 'link', attrs: { href: 'https://kora.example.test' } }, { type: 'color', attrs: { color: '#aabbcc' } }), { type: 'hardBreak' }, words('daily', { type: 'highlight', attrs: { color: 'accent' } })] },
    { type: 'paragraph' }, bullets('One', 'Two'), { ...bullets('Three'), type: 'orderedList' },
  );
  const title_rich = doc({ type: 'paragraph', attrs: { size: '2xl' }, content: [words('About '), words('Kora', { type: 'underline' }, { type: 'strike' })] });
  const about = checked('about', { title: { ignored: true }, title_rich, body: '[x](javascript:ignored)', body_rich });
  assert.equal(about.title, 'About Kora'); assert.equal(about.body, 'We build apps\ndaily\n\nOne\nTwo\nThree');
  assert.deepEqual(about.title_rich, title_rich); assert.deepEqual(about.body_rich, body_rich);
  const { items } = checked('why', { items: [{ title_rich: doc(p(words('Fair'))), text_rich: doc(p(words('Pay first'))) }] });
  assert.deepEqual([items[0].title, items[0].text], ['Fair', 'Pay first']);
  const upper = checked('about', { body_rich: doc(p(words('a', { type: 'color', attrs: { color: '#AABBCC' } }))) });
  assert.equal(upper.body_rich.content[0].content[0].marks[0].attrs.color, '#aabbcc');
  assert.equal(checked('about', { body_rich: doc({ type: 'paragraph' }) }).body, '', 'text may be cleared');
});

test('rich text outside the contract is refused', () => {
  const body = (...content) => edit('about', { body_rich: doc(...content) });
  const heading = (...content) => edit('about', { title_rich: doc(...content) });
  const link = (href) => p(words('a', { type: 'link', attrs: { href } }));
  for (const value of [null, 'text', [], {}, doc(), { type: 'doc' }, { type: 'paragraph' }]) refused(edit('about', { body_rich: value }));
  refused(body({ type: 'heading' })); refused(body(p(words('')))); refused(body(p({ type: 'text' }))); refused(body(p(words('\u0007')))); refused(body(p({ type: 'image' })));
  refused(body({ ...p(), attrs: { size: 'xxl' } })); refused(body({ ...p(), attrs: { align: 'justify' } })); refused(body({ ...p(), attrs: { size: null } }));
  refused(body(p(words('a', { type: 'bold' }, { type: 'bold' })))); refused(body(p(words('a', { type: 'code' }))));
  for (const color of ['red', '#abc', 'brand:missing', 'constructor', null]) refused(body(p(words('a', { type: 'color', attrs: { color } }))));
  for (const href of ['javascript:alert(1)', '//evil.test', 'data:text/html,x', 'https://a b', 'https://a\u0000', ' https://a', null]) refused(body(link(href)), 'TALENT_PAGE_LINK_INVALID');
  const nested = bullets('a'); nested.content[0].content.push(bullets('b')); refused(body(nested), undefined, 'nested lists');
  refused(body({ type: 'bulletList', content: [] })); refused(body({ type: 'bulletList', content: [{ type: 'listItem', content: [] }] }));
  refused(heading(p(words('a')), p(words('b')))); refused(heading(p())); refused(heading(p(words('  ')))); refused(heading(bullets('a'))); refused(heading(p(words('a'), { type: 'hardBreak' }))); refused(heading(link('https://a.test')));
});

test('rich text limits are counted on the plain text, the blocks and the pieces', () => {
  const body = (...content) => edit('about', { body_rich: doc(...content) });
  const many = (count, make) => Array.from({ length: count }, make);
  assert.ok(validateContent(body(p(words('a'.repeat(5000)))))); refused(body(p(words('a'.repeat(5000))), p(words('a'))));
  assert.ok(validateContent(body(...many(200, () => p())))); refused(body(...many(201, () => p())));
  assert.ok(validateContent(body(bullets(...many(199, () => 'a'))))); refused(body(bullets(...many(200, () => 'a'))), undefined, 'paragraphs in lists count');
  assert.ok(validateContent(body(p(...many(1000, () => words('a')))))); refused(body(p(...many(1001, () => words('a')))));
  refused(edit('about', { title_rich: doc(p(words('a'.repeat(201)))) })); refused(edit('why', { items: [{ title: 'a', text_rich: doc(p(words('a'.repeat(601)))) }] })); refused(edit('why', { items: [{ title_rich: doc(p(words('a'.repeat(121)))) }] }));
});

const IMAGE = { kind: 'image', image_file_id: FILE, overlay: 'ink', overlay_opacity: 40, focal: { x: 0, y: 100 } };
const button = { label: 'Join us', variant: 'outline', color: '#ffffff', shape: 'round' };
const cards = { background: 'surface', text_color: 'ink', border: 'strong', border_color: 'line', shadow: 'soft', radius: 'square', columns: 4 };
const form = { background: 'bg', text_color: 'ink', border_color: 'line', radius: 'soft', button_color: 'accent', button_shape: 'round' };

test('styles are stored as sent, whole or in part', () => {
  const style = { background: IMAGE, text_color: 'on_accent', spacing: 'none', width: 'full', divider: 'curve' };
  const image_style = { shape: 'wide', radius: 'round', focal: { x: 50, y: 50 }, alt: '' };
  const hero = { style, image_style, buttons: { primary: button, secondary: { ...button, hidden: true } } };
  for (const [type, values] of [['hero', hero], ['why', { style, cards }], ['how', { cards }], ['faq', { cards: { columns: 1 } }], ['signup', { style, form }], ['roles', { style: {} }],
    ['about', { style: { background: { kind: 'gradient', from: 'accent', to: '#000000', angle: 315 } } }], ['about', { style: { background: { kind: 'color', color: 'bg' } } }],
    ['hero', { buttons: { secondary: { hidden: false } } }]]) {
    const section = checked(type, values);
    for (const key of Object.keys(values)) assert.deepEqual(section[key], values[key], `${type} ${key}`);
  }
  assert.equal(checked('about', { style: { text_color: '#ABCDEF' } }).style.text_color, '#abcdef');
  assert.equal(checked('hero', { buttons: { primary: { label: ' Join ' } } }).buttons.primary.label, 'Join');
});

test('styles outside the contract are refused', () => {
  const without = (value, key) => { const { [key]: _, ...rest } = value; return rest; };
  const backgrounds = [null, {}, { kind: 'video' }, { kind: 'constructor' }, { kind: 'color' }, { kind: 'color', color: 'red' }, { kind: 'color', color: 'bg', angle: 0 },
    { kind: 'gradient', from: 'bg', to: 'ink', angle: 10 }, { kind: 'gradient', from: 'bg', to: 'ink' }, { kind: 'gradient', to: 'ink', angle: 0 },
    ...['image_file_id', 'overlay', 'overlay_opacity'].map((key) => without(IMAGE, key)), { ...IMAGE, image_file_id: null }, { ...IMAGE, image_file_id: 'x' }, { ...IMAGE, image_url: 'https://evil.test' },
    { ...IMAGE, overlay_opacity: 91 }, { ...IMAGE, overlay_opacity: 1.5 }, { ...IMAGE, overlay_opacity: '40' }, { ...IMAGE, focal: { x: 50 } }, { ...IMAGE, focal: { x: 50, y: 101 } }, { ...IMAGE, focal: { x: -1, y: 0 } }];
  for (const background of backgrounds) refused(edit('about', { style: { background } }), undefined, JSON.stringify(background));
  for (const style of [null, [], { spacing: 'huge' }, { width: 'xl' }, { divider: 'wave' }, { text_color: 'brand:none' }, { css: 'x' }, { background_color: 'bg' }, JSON.parse('{"__proto__":{}}')]) refused(edit('about', { style }), undefined, JSON.stringify(style));
  for (const image_style of [{ shape: 'circle' }, { alt: 'a'.repeat(201) }, { alt: 'a\nb' }, { alt: 1 }, { radius: 'pill' }]) refused(edit('hero', { image_style }));
  for (const buttons of [{ third: {} }, { primary: { hidden: true } }, { primary: { label: '' } }, { primary: { label: 'a'.repeat(61) } }, { primary: { href: 'https://a.test' } }, { secondary: { hidden: 'no' } }, { secondary: { variant: 'ghost' } }]) refused(edit('hero', { buttons }));
  for (const bad of [{ columns: 5 }, { columns: '2' }, { shadow: 'big' }, { border: 'dashed' }]) refused(edit('why', { cards: bad }));
  refused(edit('signup', { form: { button_shape: 'pill' } })); refused(edit('signup', { form: { button_label: 'Go' } }));
  // Each option belongs to certain section types only.
  refused(edit('about', { cards })); refused(edit('about', { form })); refused(edit('about', { image_style: {} })); refused(edit('about', { buttons: {} })); refused(edit('roles', { cards })); refused(edit('signup', { buttons: {} }));
});

test('images are found at any depth and leave as addresses, never as ids', () => {
  const content = validateContent({ ...edit('about', { style: { background: IMAGE } }), logo_file_id: FILE });
  assert.deepEqual(fileIds(content), [FILE, FILE]);
  const shown = withImageUrls(content, (id) => `/media/${id}`);
  assert.equal(shown.logo_url, `/media/${FILE}`); assert.equal(shown.sections[0].image_url, null);
  const { image_file_id, ...rest } = IMAGE;
  assert.deepEqual(shown.sections[1].style.background, { ...rest, image_url: `/media/${image_file_id}` });
  assert.doesNotMatch(JSON.stringify(shown), /file_id/);
});

const brand = (id, color = '#112233') => ({ id, name: `Brand ${id}`, color });
test('a palette and page style are stored, and brand colours work wherever a colour does', () => {
  const colour = 'brand:sky';
  const mark = (type) => ({ type, attrs: { color: colour } });
  const content = {
    ...base(), palette: [brand('sky', '#AABBCC'), brand('sea-2')], page_style: { heading_font: 'serif', body_font: 'technical', base_size: 'l', radius: 'round' },
    sections: base().sections.map((section) => ({ ...section, title_rich: doc(p(words('Hi', mark('color'), mark('highlight')))), ...({
      hero: { buttons: { primary: { color: colour }, secondary: { color: colour } }, body_rich: doc({ type: 'bulletList', content: [{ type: 'listItem', content: [p(words('a', mark('color')))] }] }), style: { background: { ...IMAGE, overlay: colour } } },
      about: { style: { text_color: colour, background: { kind: 'gradient', from: colour, to: 'brand:sea-2', angle: 0 } } },
      why: { style: { background: { kind: 'color', color: colour } }, cards: { background: colour, text_color: colour, border_color: colour }, items: [{ title_rich: doc(p(words('a', mark('color')))), text_rich: doc(p(words('a', mark('highlight')))) }] },
      signup: { form: { background: colour, text_color: colour, border_color: colour, button_color: colour } },
    })[section.type] })),
  };
  const once = validateContent(content);
  assert.deepEqual(validateContent(once), once);
  assert.deepEqual(once.palette, [brand('sky', '#aabbcc'), brand('sea-2')]); assert.deepEqual(once.page_style, content.page_style);
  assert.equal(JSON.stringify(once).split(colour).length, JSON.stringify(content).split(colour).length, 'every reference is kept');
  refused({ ...content, palette: [brand('sky')] }, undefined, 'a reference to a colour that was removed');
  refused({ ...content, palette: undefined }); refused({ ...content, accent: colour }, undefined, 'the accent is always a hex');
  assert.deepEqual(validateContent({ ...base(), palette: [], page_style: {} }), { ...base(), palette: [], page_style: {} });
});

test('palettes and page styles outside the contract are refused', () => {
  const many = (count) => Array.from({ length: count }, (_, index) => brand(`c${index}`));
  assert.equal(validateContent({ ...base(), palette: many(8) }).palette.length, 8);
  for (const palette of [null, {}, many(9), [null], [brand('a'), brand('a')], [brand('No')], [brand('a', 'red')], [brand('a', 'accent')], [brand('a', 'brand:a')], [{ ...brand('a'), name: '' }], [{ ...brand('a'), name: 'a'.repeat(41) }], [{ ...brand('a'), extra: 1 }], [JSON.parse('{"__proto__":{"id":"a"},"name":"a","color":"#000000"}')]]) refused({ ...base(), palette }, undefined, JSON.stringify(palette));
  for (const page_style of [null, [], { heading_font: 'Inter' }, { body_font: 'constructor' }, { base_size: 'xl' }, { radius: 'pill' }, { css: 'x' }]) refused({ ...base(), page_style }, undefined, JSON.stringify(page_style));
  refused({ ...edit('about', { style: { text_color: 'brand:' } }), palette: [brand('a')] }); refused({ ...edit('about', { style: { text_color: 'brand:__proto__' } }), palette: [brand('a')] });
});

test('phones may differ in size, alignment, spacing and visibility, and sections in motion', () => {
  const style = { animation: 'slide', phone: { size: 's', align: 'center', spacing: 'compact', hidden: true } };
  for (const type of ['hero', 'about', 'why', 'roles', 'how', 'faq']) assert.deepEqual(checked(type, { style }).style, style);
  assert.deepEqual(checked('about', { style: { phone: {} } }).style, { phone: {} });
  assert.deepEqual(checked('signup', { style: { ...style, phone: { size: 's', hidden: false } } }).style.phone, { size: 's', hidden: false });
  for (const hidden of [true, 'no', null]) refused(edit('signup', { style: { phone: { hidden } } }), undefined, 'sign-up is shown on phones');
  for (const animation of ['none', 'fade', 'slide']) assert.deepEqual(validateContent({ ...base(), page_style: { animation } }).page_style, { animation });
  refused({ ...base(), page_style: { animation: 'bounce' } }); refused({ ...base(), page_style: { phone: {} } });
  for (const bad of [{ animation: 'spin' }, { animation: true }, { phone: null }, { phone: { size: 'xs' } }, { phone: { align: 'justify' } }, { phone: { spacing: 'huge' } }, { phone: { hidden: 'yes' } }, { phone: { width: 'full' } }, { phone: { background: { kind: 'color', color: 'bg' } } }, { phone: JSON.parse('{"__proto__":{}}') }]) refused(edit('about', { style: bad }), undefined, JSON.stringify(bad));
});

const add = (type, values) => ({ ...base(), sections: [...base().sections, { id: 'new', type, enabled: true, title: 'New', ...values }] });
const added = (type, values) => { const once = validateContent(add(type, values)); assert.deepEqual(validateContent(once), once); return once.sections.at(-1); };
test('the six new section types are stored, and may start empty', () => {
  const style = { spacing: 'roomy', phone: { hidden: true } };
  for (const type of ['stats', 'testimonials', 'logos', 'gallery']) assert.deepEqual(added(type, { items: [], style, cards }), { id: 'new', type, enabled: true, title: 'New', items: [], style, cards });
  assert.deepEqual(added('stats', { items: [{ title: '120+', text: 'Projects' }, { title: '9' }] }).items, [{ title: '120+', text: 'Projects' }, { title: '9', text: '' }]);
  const people = [{ title: 'Ada', text: 'Great team.', role: 'Engineer', image_file_id: FILE }, { title: 'Bola', text: 'Fair pay.' }, { title: 'Chi', text: 'Clear briefs.', role: '', image_file_id: null }];
  assert.deepEqual(added('testimonials', { items: people }).items, people);
  const quoted = doc(p(words('Kind people', { type: 'italic' })));
  assert.deepEqual(added('testimonials', { items: [{ title: 'Ada', text_rich: quoted }] }).items, [{ title: 'Ada', text: 'Kind people', text_rich: quoted }]);
  const logos = [{ title: 'Kora', image_file_id: FILE, url: 'https://kora.example.test/?a=b' }, { title: 'Lumen', image_file_id: FILE }];
  assert.deepEqual(added('logos', { items: logos }).items, logos);
  assert.deepEqual(added('gallery', { items: [{ title: 'Office', image_file_id: FILE }] }).items, [{ title: 'Office', image_file_id: FILE }]);
  assert.deepEqual(added('video', {}), { id: 'new', type: 'video', enabled: true, title: 'New', body: '', video_url: '', image_file_id: null });
  assert.deepEqual(added('cta', { body: 'Join', buttons: { primary: button } }), { id: 'new', type: 'cta', enabled: true, title: 'New', body: 'Join', buttons: { primary: button } });
  assert.deepEqual(fileIds(validateContent(add('logos', { items: logos }))), [FILE, FILE]);
});

test('new sections outside the contract are refused', () => {
  const person = { title: 'Ada', text: 'Great' }; const logo = { title: 'Kora', image_file_id: FILE };
  for (const type of ['stats', 'testimonials', 'logos', 'gallery']) { refused(add(type, {})); refused(add(type, { items: Array(13).fill({ ...person, ...logo }) })); refused(add(type, { items: [null] })); refused(add(type, { items: [], body: '' })); }
  for (const item of [{ title: 'Ada' }, { text: 'Great' }, { ...person, text: ' ' }, { title: 'Ada', text_rich: doc({ type: 'paragraph' }) }, { ...person, role: 'a'.repeat(121) }, { ...person, role: 'a\nb' }, { ...person, image_file_id: 'x' }, { ...person, url: 'https://a.test' }]) refused(add('testimonials', { items: [item] }), undefined, JSON.stringify(item));
  for (const type of ['logos', 'gallery']) for (const item of [{ title: 'Kora' }, { ...logo, image_file_id: null }, { image_file_id: FILE }, { ...logo, text: 'a' }]) refused(add(type, { items: [item] }), undefined, JSON.stringify(item));
  refused(add('gallery', { items: [{ ...logo, url: 'https://a.test' }] })); refused(add('stats', { items: [logo] })); refused(add('cta', { items: [] })); refused(add('cta', { cards })); refused(add('video', { buttons: {} }));
  for (const url of ['javascript:alert(1)', 'mailto:a@b.test', 'kora.test', 'https://', '', null]) refused(add('logos', { items: [{ ...logo, url }] }), 'TALENT_PAGE_LINK_INVALID', String(url));
});

test('a video link is one YouTube or Vimeo video, checked by its host', () => {
  for (const url of ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10', 'https://m.youtube.com/watch?v=dQw4w9WgXcQ', 'http://youtu.be/dQw4w9WgXcQ?si=x', 'https://youtube.com/shorts/dQw4w9WgXcQ', 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ', 'https://www.youtube.com/live/dQw4w9WgXcQ',
    'https://vimeo.com/76979871', 'https://vimeo.com/76979871/abc123def0', 'https://vimeo.com/channels/staffpicks/76979871', 'https://player.vimeo.com/video/76979871?h=abc']) assert.equal(added('video', { video_url: url }).video_url, url);
  for (const url of ['https://youtube.com.evil.test/watch?v=dQw4w9WgXcQ', 'https://evil.test/youtube.com/watch?v=dQw4w9WgXcQ', 'https://youtube.com@evil.test/watch?v=dQw4w9WgXcQ', 'https://notyoutube.com/watch?v=dQw4w9WgXcQ', 'https://www.youtube.com/@kora', 'https://www.youtube.com/watch?v=short', 'https://www.youtube.com/playlist?list=x', 'https://youtu.be/', 'https://vimeo.com/about', 'https://constructor/1']) refused(add('video', { video_url: url }), undefined, url);
  for (const url of ['javascript:alert(1)', 'youtube.com/watch?v=dQw4w9WgXcQ', 'mailto:a@youtube.com', 7]) refused(add('video', { video_url: url }), 'TALENT_PAGE_LINK_INVALID', String(url));
});

const COLUMNS = { one: 1, two: 2, wide_narrow: 2, narrow_wide: 2, three: 3, four: 4 };
// A blank section with one row; `elements` go in its first column. Ids are made unique unless given.
const row = (id, layout, elements = [], values = {}) => ({ id, layout, ...values, columns: Array.from({ length: COLUMNS[layout] }, (_, index) => ({ id: `${id}-c${index}`, elements: index ? [] : elements.map((element, n) => ({ id: `${id}-e${n}`, ...element })) })) });
const holding = (...elements) => ({ rows: [row('r', 'one', elements)] });
const blank = (values) => ({ ...base(), sections: [...base().sections, { id: 'new', type: 'blank', enabled: true, ...values }] });
const built = (values, page = {}) => { const once = validateContent({ ...blank(values), ...page }); assert.deepEqual(validateContent(once), once, 'validating again changes nothing'); return once.sections.at(-1); };
const elements = (...list) => built(holding(...list)).rows[0].columns[0].elements;
const notBuilt = (values, code, message) => refused(blank(values), code, message);

test('a blank section stores every element, row and box option as sent', () => {
  const box = { background: 'surface', text_color: 'ink', border: 'line', border_color: '#aabbcc', shadow: 'strong', radius: 'soft' };
  const image_style = { shape: 'square', radius: 'round', focal: { x: 1, y: 2 }, alt: 'Our office' };
  const full = [
    { type: 'heading', title: 'Hello', title_rich: doc({ ...p(words('Hello', { type: 'bold' })), attrs: { size: 'xl', align: 'center' } }), level: 'small' },
    { type: 'text', text: 'One\nTwo', text_rich: doc(p(words('One', { type: 'link', attrs: { href: 'https://a.test' } })), bullets('Two')) },
    { type: 'picture', image_file_id: FILE, image_style, align: 'right' },
    { type: 'button', ...button, align: 'center', target: { kind: 'section', section_id: 'not-on-this-page' } },
    { type: 'button', target: { kind: 'url', href: 'http://kora.example.test/jobs?a=b' } }, { type: 'button', target: { kind: 'email', address: "Jo.o'neil+jobs@mail.kora-studio.test" } },
    { type: 'video', video_url: 'https://youtu.be/dQw4w9WgXcQ', image_file_id: FILE, image_style, title: 'A day here' },
    { type: 'icon', icon: 'heart-handshake', size: '2xl', color: 'accent', shape: 'round', background: '#ffffff', align: 'left' },
    { type: 'divider', color: 'line', weight: 'thick', width: 'short', align: 'center' }, { type: 'spacer', size: 'xl' },
  ].map((element, index) => ({ id: `e${index}`, phone_hidden: index % 2 === 0, ...element }));
  const options = { gap: 'large', align: 'middle', phone: 'right_first' };
  const rows = [row('a', 'two', full, options), row('b', 'wide_narrow', [], { gap: 'none', align: 'top', phone: 'side_by_side' }), row('c', 'narrow_wide'), row('d', 'three', [], { gap: 'small', align: 'bottom' }), row('e', 'four'), row('f', 'one')];
  rows[0].columns[1].box = box; rows[1].columns[0].box = {};
  const values = { name: 'Culture', style: { background: IMAGE, phone: { hidden: true } }, rows };
  assert.deepEqual(built(values), { id: 'new', type: 'blank', enabled: true, ...values });
  assert.deepEqual(built({ rows: [] }), { id: 'new', type: 'blank', enabled: true, rows: [] });
  assert.equal(built({ name: ' Culture ', rows: [] }).name, 'Culture');
  assert.equal(built(holding(full[0], { ...full[0], id: 'x', title: 'ignored' })).rows[0].columns[0].elements[1].title, 'Hello', 'rich text decides the plain title');
  assert.deepEqual(fileIds(validateContent(blank(values))), [FILE, FILE, FILE]);
  const shown = withImageUrls(validateContent(blank(values)), (id) => `/media/${id}`).sections.at(-1).rows[0].columns[0].elements;
  assert.deepEqual([shown[2].image_url, shown[6].image_url], [`/media/${FILE}`, `/media/${FILE}`]); assert.doesNotMatch(JSON.stringify(shown), /file_id/);
});

test('unfinished elements are kept', () => {
  const emptied = doc({ type: 'paragraph', attrs: { size: 'l' } });
  assert.deepEqual(elements({ type: 'heading' }, { type: 'heading', title: '  ' }, { type: 'heading', title_rich: emptied }, { type: 'text' }, { type: 'text', text_rich: emptied }, { type: 'picture' }, { type: 'picture', image_file_id: null }, { type: 'button' }, { type: 'video' }, { type: 'video', video_url: '', image_file_id: null }, { type: 'divider' }), [
    { type: 'heading', title: '' }, { type: 'heading', title: '' }, { type: 'heading', title: '', title_rich: emptied }, { type: 'text', text: '' }, { type: 'text', text: '', text_rich: emptied }, { type: 'picture', image_file_id: null }, { type: 'picture', image_file_id: null },
    { type: 'button' }, { type: 'video', video_url: '', image_file_id: null }, { type: 'video', video_url: '', image_file_id: null }, { type: 'divider' },
  ].map((element, index) => ({ id: `r-e${index}`, ...element })));
  refused(edit('about', { title: '' }), undefined, 'other sections still need a heading'); refused(edit('about', { title_rich: emptied }));
});

test('blank sections outside the contract are refused', () => {
  for (const values of [{}, { rows: null }, { rows: {} }, { rows: [null] }, { rows: [], title: 'A' }, { rows: [], title_rich: doc(p(words('A'))) }, { rows: [], body: '' }, { rows: [], items: [] }, { rows: [], cards }, { rows: [], name: '' }, { rows: [], name: 'a\nb' }, { rows: [], name: 'a'.repeat(61) }, { rows: [], name: null }]) notBuilt(values, undefined, JSON.stringify(values));
  refused(edit('about', { name: 'About' }), undefined, 'only blank sections have a private name'); refused(edit('about', { rows: [] }));
  const bad = {
    heading: [{ title: 'a'.repeat(201) }, { title: 'a\nb' }, { title: 5 }, { level: 'h1' }, { title_rich: null }, { title_rich: doc(p(words('a')), p(words('b'))) }, { title_rich: doc(bullets('a')) }, { text: 'a' }],
    text: [{ text: 'a'.repeat(2001) }, { text_rich: doc(p(words('a'.repeat(2001)))) }, { text: 5 }, { title: 'a' }],
    picture: [{ image_file_id: 'x' }, { image_url: 'https://evil.test/x.png' }, { image_style: { shape: 'circle' } }, { align: 'justify' }, { alt: 'a' }],
    button: [{ label: '' }, { label: 'a'.repeat(61) }, { variant: 'ghost' }, { hidden: true }, { href: 'https://a.test' }, { target: null }, { target: {} }, { target: { kind: 'constructor' } }, { target: { kind: 'phone', number: '1' } }, { target: { kind: 'section' } }, { target: { kind: 'section', section_id: '#hero' } }, { target: { kind: 'section', section_id: 'hero', href: 'https://a.test' } }, { target: { kind: 'email' } }],
    video: [{ video_url: 'https://evil.test/watch?v=dQw4w9WgXcQ' }, { image_file_id: 'x' }, { title: '' }, { title: 'a'.repeat(121) }, { body: 'a' }],
    icon: [{}, { icon: 'Heart' }, { icon: '' }, { icon: '<svg>' }, { icon: 'a'.repeat(41) }, { icon: 'heart', size: 'xs' }, { icon: 'heart', shape: 'circle' }, { icon: 'heart', background: { kind: 'color', color: 'bg' } }, { icon: 'heart', label: 'Love' }],
    divider: [{ weight: 'bold' }, { width: 'wide' }, { color: 'red' }], spacer: [{}, { size: '2xl' }, { size: 's', align: 'left' }], html: [{}], constructor: [{}],
  };
  for (const [type, list] of Object.entries(bad)) for (const values of list) notBuilt(holding({ type, ...values }), undefined, `${type} ${JSON.stringify(values)}`);
  for (const values of [{ id: 'No Spaces' }, { id: null }, { phone_hidden: 'yes' }, { phone_hidden: null }, { columns: 2 }]) notBuilt(holding({ type: 'button', ...values }), undefined, JSON.stringify(values));
  for (const values of [{ layout: 'five' }, { layout: ['one'] }, { layout: 'constructor' }, { layout: undefined }, { gap: 'huge' }, { align: 'left' }, { phone: 'left_first' }, { columns: undefined }, { style: {} }]) notBuilt({ rows: [{ ...row('r', 'one'), ...values }] }, undefined, JSON.stringify(values));
  for (const values of [{ box: null }, { box: { columns: 2 } }, { box: { background: { kind: 'color', color: 'bg' } } }, { box: { shadow: 'big' } }, { elements: undefined }, { rows: [] }]) notBuilt({ rows: [{ ...row('r', 'one'), columns: [{ id: 'c', elements: [], ...values }] }] }, undefined, JSON.stringify(values));
});

test('unknown fields are refused at every depth of a blank section, prototype keys included', () => {
  const things = [
    { type: 'heading', title: 'a' }, { type: 'text', text: 'a' }, { type: 'picture', image_file_id: null, image_style: {} }, { type: 'button', target: { kind: 'section', section_id: 'hero' } }, { type: 'button', target: { kind: 'url', href: 'https://a.test' } }, { type: 'button', target: { kind: 'email', address: 'a@b.test' } },
    { type: 'video', image_style: { focal: { x: 1, y: 1 } } }, { type: 'icon', icon: 'heart' }, { type: 'divider' }, { type: 'spacer', size: 's' },
  ];
  const section = blank({ rows: [row('r', 'one', things)] }).sections.at(-1);
  section.rows[0].columns[0].box = {};
  // Every object in the section, by its path, gets each unknown key in turn.
  const paths = (value, path = []) => (value && typeof value === 'object' ? [...(Array.isArray(value) ? [] : [path]), ...Object.entries(value).flatMap(([key, child]) => paths(child, [...path, key]))] : []);
  const found = paths(section);
  assert.equal(found.length, 1 + 1 + 1 + 1 + things.length + 3 + 3, 'section, row, column, box, elements, targets, picture and video options');
  assert.ok(validateContent({ ...base(), sections: [...base().sections, section] }));
  for (const path of found) for (const key of ['extra', '__proto__', 'constructor', 'toString']) {
    const changed = structuredClone(section);
    Object.defineProperty(path.reduce((value, step) => value[step], changed), key, { value: { x: 1 }, enumerable: true, configurable: true, writable: true });
    refused({ ...base(), sections: [...base().sections, changed] }, undefined, `${path.join('.')} ${key}`);
  }
});

test('a blank section has as many columns as its layout, up to 6 rows and 40 elements, and its own ids', () => {
  for (const [layout, count] of Object.entries(COLUMNS)) for (const other of [0, 1, 2, 3, 4, 5]) {
    const value = { rows: [{ id: 'r', layout, columns: Array.from({ length: other }, (_, index) => ({ id: `c${index}`, elements: [] })) }] };
    if (other === count) assert.equal(built(value).rows[0].columns.length, count); else notBuilt(value, undefined, `${layout} with ${other}`);
  }
  const rows = (count) => Array.from({ length: count }, (_, index) => row(`r${index}`, 'one'));
  assert.equal(built({ rows: rows(6) }).rows.length, 6); notBuilt({ rows: rows(7) });
  const spacers = (count) => Array(count).fill({ type: 'spacer', size: 's' });
  assert.ok(built({ rows: [row('a', 'one', spacers(20)), row('b', 'one', spacers(20))] })); notBuilt({ rows: [row('a', 'one', spacers(20)), row('b', 'one', spacers(21))] }, undefined, 'elements are counted across the section');
  assert.ok(built(holding(...spacers(40)))); notBuilt(holding(...spacers(41)));
  notBuilt({ rows: [row('a', 'one'), row('a', 'two')] }); notBuilt({ rows: [row('a', 'one', [{ type: 'button', id: 'same' }]), row('b', 'one', [{ type: 'button', id: 'same' }])] }, undefined, 'elements in different rows');
  notBuilt({ rows: [row('a', 'one', [{ type: 'button', id: 'a' }])] }, undefined, 'an element and its row'); notBuilt({ rows: [row('a', 'one', [{ type: 'button', id: 'a-c0' }])] }, undefined, 'an element and its column');
  const twice = blank(holding({ type: 'button', id: 'hero' })); twice.sections.push({ ...twice.sections.at(-1), id: 'second' });
  assert.ok(validateContent(twice), 'ids only have to be unique within their own section');
});

test('button links are web addresses or one bare email address', () => {
  const to = (target) => holding({ type: 'button', target });
  for (const href of ['javascript:alert(1)', 'mailto:a@b.test', '//a.test', 'https://', 'https://a b', 'https://a.test\n', '', null]) notBuilt(to({ kind: 'url', href }), 'TALENT_PAGE_LINK_INVALID', String(href));
  for (const address of ['', null, 'a', 'a@b', '@b.test', 'mailto:a@b.test', 'a@b.test?subject=x', 'a?bcc=c@d.test', 'a@b.test&bcc=c@d.test', 'a@b.test,c@d.test', 'a@b.test;c@d.test', 'a@b.test\n', 'a@b.test\r\nBcc:c@d.test', 'a%0ABcc@b.test', 'a@b.test%3Fcc=c', 'a b@c.test', ' a@b.test', '<a@b.test>', '"a"@b.test', 'a@b.test#x', 'a@b..test', 'a@@b.test', `${'a'.repeat(250)}@b.test`]) notBuilt(to({ kind: 'email', address }), undefined, String(address));
});

test('any single link is at most 5000 characters', () => {
  const long = (length, start = 'https://a.test/') => start + 'a'.repeat(length - start.length);
  const linked = (href) => edit('about', { body_rich: doc(p(words('a', { type: 'link', attrs: { href } }))) });
  const logo = (url) => add('logos', { items: [{ title: 'Kora', image_file_id: FILE, url }] });
  const film = (video_url) => add('video', { video_url });
  const button = (href) => blank(holding({ type: 'button', target: { kind: 'url', href } }));
  for (const [make, start] of [[linked], [linked, 'mailto:a@b.test?subject='], [logo], [button], [film, 'https://youtu.be/dQw4w9WgXcQ?si=']]) { assert.ok(validateContent(make(long(5000, start)))); refused(make(long(5001, start)), 'TALENT_PAGE_LINK_INVALID'); }
});

test('brand colours work in elements and boxes', () => {
  const colour = 'brand:sky';
  const mark = { type: 'color', attrs: { color: colour } };
  const values = holding({ type: 'heading', title: 'a', title_rich: doc(p(words('a', mark))) }, { type: 'text', text: 'a', text_rich: doc(p(words('a', mark))) }, { type: 'button', color: colour }, { type: 'icon', icon: 'heart', color: colour, background: colour }, { type: 'divider', color: colour });
  values.rows[0].columns[0].box = { background: colour, text_color: colour, border_color: colour };
  const section = built(values, { palette: [brand('sky')] });
  assert.deepEqual(section.rows, values.rows);
  notBuilt(values); refused({ ...blank(values), palette: [brand('sea')] });
  for (const element of values.rows[0].columns[0].elements) notBuilt(holding(element), undefined, `${element.type} without the palette`);
});

test('a web address with an accented domain keeps saving however many were checked before', () => {
  const items = Array.from({ length: 12 }, (_, n) => ({ title: 'Kora', image_file_id: FILE, url: `https://café-${n}.example.test/` }));
  // Parsed like a request body: the fault this guards against depends on how the text is held in memory.
  const content = JSON.parse(JSON.stringify(edit('about', {})));
  content.sections.push(JSON.parse(JSON.stringify({ id: 'logos', type: 'logos', enabled: true, title: 'Logos', items })));
  for (let n = 0; n < 1500; n += 1) validateContent(content);
});
