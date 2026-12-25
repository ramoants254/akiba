import type { Metadata } from 'next';
import './style.css';
export const metadata: Metadata={title:'Akiba — money, made clearer',description:'A Kenyan KES account platform for M-Pesa deposits, internal transfers, and savings goals.'};
export default function RootLayout({children}:{children:React.ReactNode}){return <html lang="en"><body>{children}</body></html>}
