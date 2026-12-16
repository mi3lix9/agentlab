/* eslint-disable jsx-a11y/anchor-has-content, jsx-a11y/control-has-associated-label, jsx-a11y/prefer-tag-over-role -- the row or tile fills these with its title, and a whole row is the checkbox or radio */
import { Link } from 'react-router';

// What a pressable row or tile is, for its `render`: a page of the hub, a link out, or an action.

/** A page of the hub. */
export const page = (to: string) => <Link to={to} />;

/** A page elsewhere: a new tab for another site, the same tab for this host's (an agent's terminal or files). */
export const link = (href: string) =>
  /^https?:/.test(href) ? <a href={href} target="_blank" rel="noopener noreferrer" /> : <a href={href} />;

/** Something done here. */
export const press = (onPress: () => void) => <button type="button" onClick={onPress} />;

/** A row that ticks or unticks one thing: a tool a companion may call. */
export const check = (on: boolean, onToggle: () => void) => (
  <button type="button" role="checkbox" aria-checked={on} onClick={onToggle} />
);

/** A row that is one of several answers: a Linear team. */
export const choose = (on: boolean, onPick: () => void) => (
  <button type="button" role="radio" aria-checked={on} onClick={onPick} />
);
