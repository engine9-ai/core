/** A browser's cookies: stores Set-Cookie headers, drops cleared ones, oldest first. */
export function cookieJar() {
  const cookies = new Map();
  return {
    store(setCookies) {
      for (const header of setCookies) {
        const pair = header.split(';')[0];
        const eq = pair.indexOf('=');
        if (/; Max-Age=0(;|$)/.test(header)) cookies.delete(pair.slice(0, eq));
        else cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
      }
    },
    set: (name, value) => cookies.set(name, value),
    delete: (name) => cookies.delete(name),
    has: (name) => cookies.has(name),
    names: (prefix = '') => [...cookies.keys()].filter((name) => name.startsWith(prefix)),
    header: () => [...cookies].map(([name, value]) => `${name}=${value}`).join('; ')
  };
}
