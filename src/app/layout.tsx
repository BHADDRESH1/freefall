import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "TECHLURA Freefall Voice — Local Parakeet + Ollama Control",
  description:
    "Real-time voice control frontend for Windows Freefall using offline Parakeet v3 speech recognition and Ollama qwen3.5:2b.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}
