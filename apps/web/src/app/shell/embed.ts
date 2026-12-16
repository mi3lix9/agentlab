import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { setEmbedTokens } from '@agentlab/ui/embed';
import { showScheme } from '@agentlab/ui/mode';
import { embedded, openOutside, tellParent } from '@/shared/api/embed';
import { fromParent, shownPath } from '@/shared/utils/embed';

/** In embed mode (framed by the T3 desktop's frontend), tells the frame where the page is, its title and its Needs-you
 * count, and follows the frame's look and the pages it sends us to; a link to another site opens through the frame.
 * Outside embed mode it does nothing. */
export function useEmbedBridge(title: string, badge: number): boolean {
  const on = embedded();
  const navigate = useNavigate();
  const { pathname, search, hash } = useLocation();
  useEffect(() => {
    if (!on) return;
    let told = false;
    tellParent({ source: 'agentlab', type: 'ready' });
    const listen = (e: MessageEvent) => {
      const m = fromParent(e.origin, e.data);
      if (m?.type === 'theme') {
        showScheme(m.scheme);
        setEmbedTokens(m.tokens ?? {});
        // the frame shows the page once it is drawn in T3's look
        if (!told) {
          told = true;
          requestAnimationFrame(() => {
            tellParent({ source: 'agentlab', type: 'shown' });
          });
        }
      } else if (m?.type === 'go') void navigate(m.path);
    };
    // a link that would open a tab goes to the frame, which opens it outside the app
    const outside = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || !(e.target instanceof Element)) return;
      const a = e.target.closest<HTMLAnchorElement>('a[target="_blank"][href]');
      if (!a) return;
      e.preventDefault();
      openOutside(a.href);
    };
    window.addEventListener('message', listen);
    document.addEventListener('click', outside);
    return () => {
      window.removeEventListener('message', listen);
      document.removeEventListener('click', outside);
    };
  }, [on, navigate]);
  useEffect(() => {
    if (on) tellParent({ source: 'agentlab', type: 'navigate', path: shownPath(pathname, search, hash) });
  }, [on, pathname, search, hash]);
  useEffect(() => {
    // the frame ignores a title that starts with '/'
    if (on) tellParent({ source: 'agentlab', type: 'title', title: title.startsWith('/') ? title.slice(1) : title });
  }, [on, title]);
  useEffect(() => {
    if (on) tellParent({ source: 'agentlab', type: 'badge', count: badge });
  }, [on, badge]);
  return on;
}
