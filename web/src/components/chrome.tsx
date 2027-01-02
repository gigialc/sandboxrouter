import Link from "next/link";
import { ThemeToggle } from "./ThemeToggle";
import { MobileNav } from "@/components/MobileNav";
import { AGENTINFRA_URL, HOSTED_PUBLIC, HOSTED_URL, NPM_URL, REPO, REPO_PUBLIC, site } from "@/lib/site";

export function Logo({ className = "" }: { className?: string }) {
  return (
    <span className={`inline-flex items-center gap-2 text-[15px] tracking-tight ${className}`}>
      <svg width="18" height="18" viewBox="0 0 22 22" aria-hidden="true">
        <path d="M1.5 11H7c3 0 3.5-7 8-7M7 11h8M7 11c3 0 3.5 7 8 7" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="square" />
        <rect x="15.5" y="2" width="4" height="4" className="fill-accent" />
        <rect x="15" y="8.5" width="5" height="5" className="fill-accent" />
        <rect x="15.5" y="16" width="4" height="4" className="fill-accent" />
      </svg>
      sandboxRouter
    </span>
  );
}

const NAV = [
  { href: "/providers", label: "Providers" },
  { href: "/benchmarks", label: "Benchmarks" },
  { href: "/docs", label: "Docs" },
  ...(REPO_PUBLIC ? [{ href: REPO, label: "GitHub" }] : []),
];

export function Nav() {
  return (
    <header className="sticky top-0 z-30 border-b border-line bg-bg/90 backdrop-blur-md">
      <div className="flex h-14 items-center px-2.5 min-[320px]:px-5 sm:px-10">
        <Link href="/" aria-label="sandboxRouter home">
          <Logo />
        </Link>
        <nav className="ml-auto flex items-center gap-1 text-[13px] text-ink-2 min-[320px]:gap-2.5 sm:gap-4 lg:gap-7">
          {NAV.map((n) => (
            <Link key={n.href} href={n.href} className="hidden hover:text-ink sm:block">
              {n.label}
            </Link>
          ))}
          <MobileNav links={NAV} />
          <ThemeToggle />
          {HOSTED_PUBLIC ? (
            <>
              {/* GitHub sign-in opens the account the first time, so both go there; Sign up shows what you get first. */}
              <a href={`https://sandboxrouter-hosted.onrender.com/auth/github`} className="hidden hover:text-ink sm:block">
                Sign in
              </a>
              <a href={`${HOSTED_URL}/dashboard`} className="bg-ink px-3 py-1.5 text-[13px] font-medium text-bg hover:bg-ink-2 min-[320px]:px-4">
                Sign up
              </a>
            </>
          ) : (
            <Link href="/docs#quickstart" className="bg-ink px-4 py-1.5 text-[13px] font-medium text-bg hover:bg-ink-2">
              Quickstart
            </Link>
          )}
        </nav>
      </div>
    </header>
  );
}

type FooterLink = { href: string; label: string };

/** Footer links by what a visitor is looking for. A group with no links is left out. */
const FOOTER: { title: string; links: FooterLink[] }[] = [
  {
    title: "Product",
    links: [
      { href: "/providers", label: "Providers" },
      { href: "/benchmarks", label: "Benchmarks" },
      { href: "/playground", label: "Playground" },
      { href: "/learn", label: "Learn" },
    ],
  },
  {
    title: "Developers",
    links: [
      { href: "/docs", label: "Docs" },
      { href: "/llms.txt", label: "For agents" },
      ...(REPO_PUBLIC ? [{ href: REPO, label: "GitHub" }] : []),
      { href: NPM_URL, label: "npm" },
    ],
  },
  {
    title: "Trust",
    links: [
      { href: "/methodology", label: "Methodology" },
      { href: "/security", label: "Security" },
      { href: AGENTINFRA_URL, label: "agentinfra benchmarks" },
    ],
  },
  {
    title: "Hosted",
    links: HOSTED_PUBLIC
      ? [
          { href: `${HOSTED_URL}/dashboard`, label: "Dashboard" },
          { href: `${HOSTED_URL}/terms`, label: "Terms" },
          { href: `${HOSTED_URL}/privacy`, label: "Privacy" },
        ]
      : [],
  },
];

function FooterItem({ href, label }: FooterLink) {
  // Pages of this site go through the router; files and other sites are plain links.
  const page = href.startsWith("/") && !href.includes(".");
  return page ? (
    <Link href={href} className="text-ink-2 hover:text-ink">
      {label}
    </Link>
  ) : (
    <a href={href} className="text-ink-2 hover:text-ink">
      {label}
    </a>
  );
}

export function Footer() {
  const groups = FOOTER.filter((g) => g.links.length > 0);
  return (
    <footer className="mt-32 border-t border-line">
      <div className="grid gap-x-8 gap-y-12 px-5 py-14 sm:px-10 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,3fr)] lg:py-16">
        <div className="max-w-xs">
          <Link href="/" aria-label="sandboxRouter home">
            <Logo className="text-ink" />
          </Link>
          <p className="mt-4 text-[13px] leading-6 text-muted">One API for AI agent sandboxes, with open benchmarks of what each provider costs and how it performs.</p>
        </div>
        <nav aria-label="Footer" className="grid grid-cols-2 gap-x-8 gap-y-10 sm:grid-cols-4">
          {groups.map((g) => (
            <div key={g.title}>
              <p className="text-[11px] uppercase tracking-[0.12em] text-muted">{g.title}</p>
              <ul className="mt-4 space-y-2.5 text-[13px]">
                {g.links.map((l) => (
                  <li key={l.href}>
                    <FooterItem {...l} />
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>
      </div>
      <div className="flex flex-col gap-2 border-t border-line px-5 py-5 text-[12px] text-muted sm:flex-row sm:items-center sm:px-10">
        <span>Open source, MIT.{HOSTED_PUBLIC && " Hosted keys by AlgiAI, Corp."} Not affiliated with any provider listed.</span>
        <span className="font-mono sm:ml-auto">v{site.version}</span>
      </div>
    </footer>
  );
}

export function Tag({ children }: { children: React.ReactNode }) {
  return <span className="inline-flex items-center border border-line-2 px-1.5 py-px text-[11px] text-ink-2">{children}</span>;
}

export function Button({ href, children, primary = false }: { href: string; children: React.ReactNode; primary?: boolean }) {
  const cls = primary ? "bg-accent text-on-accent hover:bg-accent-hover" : "border border-line-2 bg-bg text-ink hover:border-ink";
  const external = href.startsWith("http");
  return external ? (
    <a href={href} className={`inline-flex h-9 items-center px-4 text-[13px] font-medium ${cls}`}>
      {children}
    </a>
  ) : (
    <Link href={href} className={`inline-flex h-9 items-center px-4 text-[13px] font-medium ${cls}`}>
      {children}
    </Link>
  );
}

/**
 * A table that is wider than a phone scrolls sideways inside this box instead of widening the page.
 * Below `sm` it runs to the screen edges (cancelling the page's px-5), so the cut-off reads as "more this way".
 */
export function TableScroll({ children }: { children: React.ReactNode }) {
  return <div className="-mx-5 overflow-x-auto px-5 sm:mx-0 sm:px-0">{children}</div>;
}

/** The top of every page: a small kicker, the title, and an optional line under it. The same everywhere. */
export function PageHeader({ kicker, title, children }: { kicker: string; title: React.ReactNode; children?: React.ReactNode }) {
  return (
    <header>
      <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted">{kicker}</p>
      <h1 className="mt-5 max-w-3xl text-4xl font-normal leading-[1.08] tracking-[-0.035em] sm:text-[44px]">{title}</h1>
      {children ? <p className="mt-5 max-w-2xl text-[15px] leading-7 text-ink-2">{children}</p> : null}
    </header>
  );
}

export function SectionTitle({ id, kicker, children }: { id?: string; kicker?: string; children: React.ReactNode }) {
  return (
    <div id={id} className="scroll-mt-20">
      {kicker && <p className="mb-3 font-mono text-[11px] uppercase tracking-[0.18em] text-accent-ink">{kicker}</p>}
      <h2 className="text-2xl font-normal tracking-[-0.025em] sm:text-[28px]">{children}</h2>
    </div>
  );
}
