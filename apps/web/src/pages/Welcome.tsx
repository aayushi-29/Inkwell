import { BrandMark, CheckBadge } from '../components/Brand';
import { ThemeToggle } from '../components/ThemeToggle';

const FEATURES: { title: string; body: string }[] = [
  { title: 'Real-time collaboration', body: 'See everyone\u2019s cursor and edits land live, with no save button.' },
  { title: 'Live sessions', body: 'Start a session and share one link \u2014 anyone with it joins instantly, like a video call for your document.' },
  { title: 'Works offline', body: 'Keep typing with no connection; your changes merge in automatically once you\u2019re back.' },
  { title: 'Comments & suggestions', body: 'Discuss a passage inline, or switch to Suggesting mode and let the owner accept or reject changes.' },
  { title: 'Roles for every document', body: 'Owner, editor, commenter or viewer \u2014 shared access without giving up control.' },
  { title: 'Version history', body: 'Save a named version any time and restore it later; nothing is ever truly lost.' },
];

/**
 * The public, logged-out landing page: what Inkwell is and does. Signing in
 * or creating an account moves on to the actual app (see Login.tsx / App.tsx).
 */
export function Welcome() {
  return (
    <div className="welcome">
      <header className="welcome-top">
        <span className="wordmark">
          <BrandMark size={26} />
          <strong>Inkwell</strong>
        </span>
        <nav className="welcome-nav">
          <ThemeToggle />
          <a href="#/login" className="link">
            Sign in
          </a>
          <a href="#/signup" className="primary button-like">
            Create account
          </a>
        </nav>
      </header>

      <main className="welcome-hero">
        <h1>Write together, even offline.</h1>
        <p className="welcome-sub">
          Inkwell is a real-time collaborative editor: several people writing the same document at once, with comments,
          suggestions, live join-by-link sessions and roles to keep everyone&rsquo;s access right.
        </p>
        <div className="welcome-cta">
          <a href="#/signup" className="primary button-like">
            Get started &mdash; it&rsquo;s free
          </a>
          <a href="#/login" className="link">
            I already have an account
          </a>
        </div>
      </main>

      <section className="welcome-features">
        <ul className="feature-list feature-grid">
          {FEATURES.map((f) => (
            <li key={f.title}>
              <CheckBadge />
              <span>
                <strong>{f.title}</strong>
                <span className="muted small">{f.body}</span>
              </span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
