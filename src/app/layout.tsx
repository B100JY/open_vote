import type { Metadata } from "next";
import { Noto_Sans_KR, Geist_Mono } from "next/font/google";
import { AppFrame } from "@/components/app-frame";
import "./globals.css";

const notoSans = Noto_Sans_KR({
  variable: "--font-noto-sans",
  subsets: ["latin"],
  display: "swap",
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  metadataBase: new URL("https://vote.bluerdot.net"),
  title: "모아이투표",
  description: "문자 링크와 투표 코드로 쉽게 참여하는 온라인 투표 서비스 모아이투표. 단체 투표 생성부터 비밀투표, 결과 확인과 영수증 검증까지 지원합니다.",
  openGraph: {
    type: "website",
    locale: "ko_KR",
    siteName: "모아이투표",
    title: "모아이투표",
    description: "쉽게 참여하고 투명하게 확인하는 온라인 투표 서비스",
  },
  icons: {icon:"/icon.svg",shortcut:"/favicon.ico",apple:"/apple-touch-icon.png"},
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="ko" className={`${notoSans.variable} ${geistMono.variable}`} suppressHydrationWarning>
      <body className="min-h-full flex flex-col antialiased" suppressHydrationWarning>
        <AppFrame>{children}</AppFrame>
      </body>
    </html>
  );
}
