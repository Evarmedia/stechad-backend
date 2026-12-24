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
