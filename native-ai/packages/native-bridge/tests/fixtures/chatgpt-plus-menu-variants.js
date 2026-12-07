/**
 * The "+" menu kept from chatgpt.com (chatgpt-conversation-plus-menu.html, 2026-11-07) as the page may draw it after a
 * layout change, each row as the kept page draws it. ChatGPT's own change (seen 2026-12-02) added entries before Deep
 * research and drew no element with its plugin attribute:
 * - `unmarked`: Deep research without its data-plugin-impression-id;
 * - `lower`: that, after six new entries, twelve in all;
 * - `more`: that, behind a "More" entry that opens a menu of its own on the pointer;
 * - `absent`: eleven entries, none of them Deep research;
 * - `absentMore`: the five kept entries and "More", whose menu holds no Deep research.
 * Returns the menu's HTML and, for a "More", the HTML of the menu it opens.
 */
export const ADDED = ['Work in a project', 'Sketch', 'Agent mode', 'Study and learn', 'Shopping research', 'Canvas'];

export function plusMenuVariant(captured, variant) {
  const template = /<template data-plus-menu>([\s\S]*?)<\/template>/.exec(captured)[1];
  const rows = template.match(/<button[\s\S]*?<\/button>/g);
  const deepResearch = rows.at(-1).replace(' data-plugin-impression-id="connector_openai_deep_research"', '');
  const kept = rows.slice(0, -1);
  const added = ADDED.map((name) => rows[2].replace('Create image', name).replace('Visualize anything', 'New'));
  const more = '<button type="button" data-list-navigation-item="true" aria-haspopup="menu" aria-expanded="false" ' +
    'data-more><div data-menu-row-content="true"><span><span><span>More</span></span></span></div></button>';
  const menu = (entries) => `<div data-mention-section-items="true">${entries.join('')}</div>`;
  const submenu = (entries) => `<div role="menu">${entries.join('')}</div>`;
  return {
    unmarked: { menu: menu([...kept, deepResearch]) },
    lower: { menu: menu([...kept, ...added, deepResearch]) },
    more: { menu: menu([...kept, more]), submenu: submenu([...added.slice(0, 3), deepResearch]) },
    absent: { menu: menu([...kept, ...added]) },
    absentMore: { menu: menu([...kept, more]), submenu: submenu(added.slice(0, 3)) },
  }[variant];
}
