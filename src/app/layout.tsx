import type { Metadata, Viewport } from "next";
import { Archivo, Bricolage_Grotesque, Spline_Sans_Mono } from "next/font/google";

import { ThemeProvider, THEME_INIT_SCRIPT } from "../components/ThemeProvider";

import "./globals.css";

// §2.2: one display face used with restraint, one workhorse, one for
// notation. No face is loaded that is not used.
const title = Bricolage_Grotesque({
  variable: "--font-title",
  subsets: ["latin"],
  display: "swap",
});

const body = Archivo({
  variable: "--font-body",
  subsets: ["latin"],
  display: "swap",
});

const notation = Spline_Sans_Mono({
  variable: "--font-notation",
  subsets: ["latin"],
  display: "swap",
});

export const metadata: Metadata = {
  title: "Digital Wardrobe",
  description: "A photographic record of everything you own to wear.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    // `suppressHydrationWarning`: the inline script below sets `data-theme`
    // on this element before React hydrates, which is the whole point of it.
    // The font variables go on <html>, not <body>: `base.css` composes them
    // into `--face-*` on `:root`, and a custom property's `var()` is resolved
    // against the element it is *declared* on. With the variables one level
    // down on <body>, `--face-body` resolved to nothing and the browser fell
    // all the way back to Times — measured, not guessed.
    <html
      lang="en"
      className={`${title.variable} ${body.variable} ${notation.variable}`}
      suppressHydrationWarning
    >
      <head>
        {/*
         * Runs before first paint so no screen flashes the wrong palette.
         * Without it a pinned Chalk would show a frame of Tissue on every
         * navigation that reloads the document.
         */}
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body>
        <ThemeProvider>{children}</ThemeProvider>
      </body>
    </html>
  );
}
