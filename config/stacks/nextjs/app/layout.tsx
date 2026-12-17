import "./globals.css";

export default function RootLayout({ children }: { readonly children: unknown }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
