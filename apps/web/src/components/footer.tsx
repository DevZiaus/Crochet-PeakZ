import Link from "next/link";
import { Mail } from "lucide-react";
import { DEFAULT_CONTACT_EMAIL } from "@crochet-peakz/shared";
import { cn } from "@/lib/utils";
import { BrandLogo } from "@/components/brand-logo";
import { Container } from "@/components/container";
import { Divider } from "@/components/divider";

/**
 * Inline SVG icon for Facebook.
 */
function FacebookIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      className={className}
      aria-hidden="true"
    >
      <path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z" />
    </svg>
  );
}

/**
 * Inline SVG icon for Instagram.
 */
function InstagramIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      className={className}
      aria-hidden="true"
    >
      <path d="M12 2.163c3.204 0 3.584.012 4.85.07 3.252.148 4.771 1.691 4.919 4.919.058 1.265.069 1.645.069 4.849 0 3.205-.012 3.584-.069 4.849-.149 3.225-1.664 4.771-4.919 4.919-1.266.058-1.644.07-4.85.07-3.204 0-3.584-.012-4.849-.07-3.26-.149-4.771-1.699-4.919-4.92-.058-1.265-.07-1.644-.07-4.849 0-3.204.013-3.583.07-4.849.149-3.227 1.664-4.771 4.919-4.919 1.266-.057 1.645-.069 4.849-.069zM12 0C8.741 0 8.333.014 7.053.072 2.695.272.273 2.69.073 7.052.014 8.333 0 8.741 0 12c0 3.259.014 3.668.072 4.948.2 4.358 2.618 6.78 6.98 6.98C8.333 23.986 8.741 24 12 24c3.259 0 3.668-.014 4.948-.072 4.354-.2 6.782-2.618 6.979-6.98.059-1.28.073-1.689.073-4.948 0-3.259-.014-3.667-.072-4.947-.196-4.354-2.617-6.78-6.979-6.98C15.668.014 15.259 0 12 0zm0 5.838a6.162 6.162 0 100 12.324 6.162 6.162 0 000-12.324zM12 16a4 4 0 110-8 4 4 0 010 8zm6.406-11.845a1.44 1.44 0 100 2.881 1.44 1.44 0 000-2.881z" />
    </svg>
  );
}

/**
 * Inline SVG icon for YouTube.
 */
function YoutubeIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      className={className}
      aria-hidden="true"
    >
      <path d="M23.498 6.186a3.016 3.016 0 00-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 00.502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 002.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 002.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z" />
    </svg>
  );
}

/** One footer navigation link. */
interface FooterLink {
  label: string;
  href: string;
  /** Set to false for protected routes that redirect signed out visitors. */
  prefetch?: boolean;
}

const footerLinks = {
  shop: [
    { label: "All Products", href: "/shop" },
    { label: "Patterns", href: "/patterns" },
    { label: "Custom Orders", href: "/shop" },
    { label: "Collections", href: "/collections" },
  ],
  company: [
    { label: "About Us", href: "/about" },
    { label: "Blog", href: "/blog" },
    { label: "Contact", href: "/contact" },
  ],
  help: [
    // This protected route redirects signed out visitors to login. Prefetching
    // it would cache that redirect in the router and send a just signed in
    // customer back to the login page instead of their orders.
    { label: "Track Order", href: "/track-order", prefetch: false },
    { label: "Shipping Info", href: "/shipping" },
    { label: "Returns & Exchanges", href: "/returns" },
    { label: "FAQ", href: "/faq" },
  ],
  legal: [
    { label: "Privacy Policy", href: "/privacy" },
    { label: "Terms of Service", href: "/terms" },
    { label: "Cookie Policy", href: "/cookies" },
    { label: "Data Deletion", href: "/data-deletion" },
  ],
} satisfies Record<string, FooterLink[]>;

const socialLinks = [
  {
    label: "Facebook",
    href: "https://www.facebook.com/crochet.peakz",
    icon: FacebookIcon,
    hoverClassName: "hover:text-facebook focus-visible:text-facebook",
  },
  {
    label: "Instagram",
    href: "https://www.instagram.com/crochetpeakz/",
    icon: InstagramIcon,
    hoverClassName: "hover:text-instagram focus-visible:text-instagram",
  },
  {
    label: "YouTube",
    href: "https://youtube.com",
    icon: YoutubeIcon,
    hoverClassName: "hover:text-foreground focus-visible:text-foreground",
  },
  {
    label: "Email",
    href: `mailto:${DEFAULT_CONTACT_EMAIL}`,
    icon: Mail,
    hoverClassName: "hover:text-foreground focus-visible:text-foreground",
  },
];

/**
 * Copyright year, resolved once per server process instead of on every render.
 * A long lived server picks up a new year on its next restart or deploy.
 */
const copyrightYear = new Date().getFullYear();

/**
 * Storefront footer with four link columns, social icons, and copyright.
 * Uses design tokens throughout. Responsive grid layout.
 */
function Footer() {
  return (
    <footer className="border-t border-border bg-card" role="contentinfo">
      <Container>
        <div className="py-12 sm:py-16">
          <div className="grid grid-cols-2 gap-8 sm:grid-cols-4 lg:grid-cols-5">
            {/* Brand column */}
            <div className="col-span-2 sm:col-span-4 lg:col-span-2">
              <Link
                href="/"
                className="inline-flex min-h-11 items-center transition-opacity duration-200 hover:opacity-80 motion-reduce:transition-none"
                aria-label="Crochet PeakZ home"
              >
                <BrandLogo size="md" />
              </Link>
              <p className="mt-3 max-w-xs text-sm text-muted-foreground">
                Premium handmade crochet products, patterns, and custom
                commissions from Bangladesh to the world.
              </p>
              <div className="mt-4 flex items-center gap-3">
                {socialLinks.map((social) => {
                  const isExternal = social.href.startsWith("http");
                  return (
                    <a
                      key={social.label}
                      href={social.href}
                      target={isExternal ? "_blank" : undefined}
                      rel={isExternal ? "noopener noreferrer" : undefined}
                      className={cn(
                        "flex size-11 items-center justify-center rounded-lg text-muted-foreground transition-colors duration-200 hover:bg-muted motion-reduce:transition-none",
                        social.hoverClassName,
                      )}
                      aria-label={social.label}
                    >
                      <social.icon className="size-5" aria-hidden="true" />
                    </a>
                  );
                })}
              </div>
            </div>

            {/* Link columns */}
            <div>
              <h3 className="text-sm font-semibold uppercase tracking-wider text-foreground">
                Shop
              </h3>
              <ul className="mt-3 space-y-1">
                {footerLinks.shop.map((link) => (
                  <li key={link.label}>
                    <Link
                      href={link.href}
                      className="flex min-h-11 items-center text-sm text-muted-foreground transition-colors duration-200 hover:text-foreground motion-reduce:transition-none"
                    >
                      {link.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>

            <div>
              <h3 className="text-sm font-semibold uppercase tracking-wider text-foreground">
                Company
              </h3>
              <ul className="mt-3 space-y-1">
                {footerLinks.company.map((link) => (
                  <li key={link.label}>
                    <Link
                      href={link.href}
                      className="flex min-h-11 items-center text-sm text-muted-foreground transition-colors duration-200 hover:text-foreground motion-reduce:transition-none"
                    >
                      {link.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>

            <div>
              <h3 className="text-sm font-semibold uppercase tracking-wider text-foreground">
                Help
              </h3>
              <ul className="mt-3 space-y-1">
                {footerLinks.help.map((link) => (
                  <li key={link.label}>
                    <Link
                      href={link.href}
                      prefetch={link.prefetch}
                      className="flex min-h-11 items-center text-sm text-muted-foreground transition-colors duration-200 hover:text-foreground motion-reduce:transition-none"
                    >
                      {link.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>

        <Divider />

        <div className="flex flex-col items-center justify-between gap-4 py-6 sm:flex-row">
          <p className="text-xs text-muted-foreground">
            &copy; {copyrightYear} Crochet PeakZ. All rights reserved.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-1">
            {footerLinks.legal.map((link) => (
              <Link
                key={link.label}
                href={link.href}
                className="inline-flex min-h-11 min-w-11 items-center justify-center px-2 text-xs text-muted-foreground transition-colors duration-200 hover:text-foreground motion-reduce:transition-none"
              >
                {link.label}
              </Link>
            ))}
          </div>
        </div>
      </Container>
    </footer>
  );
}

export { FacebookIcon, Footer, footerLinks, InstagramIcon, socialLinks };
