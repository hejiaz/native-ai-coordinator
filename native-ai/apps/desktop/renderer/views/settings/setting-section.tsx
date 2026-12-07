import React from 'react';

/** One setting: its title and one line of help on the left, its controls on the right, hairlines between. */
export function SettingSection({ title, help, children }: {
  title: string;
  help?: React.ReactNode;
  children: React.ReactNode;
}): React.JSX.Element {
  return <section className="setting-section">
    <div className="setting-title"><h2>{title}</h2>{help && <p className="help">{help}</p>}</div>
    <div className="setting-controls">{children}</div>
  </section>;
}
