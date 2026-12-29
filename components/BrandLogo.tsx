import React from 'react';

interface BrandLogoProps {
  size?: 'sm' | 'md' | 'lg';
  showWordmark?: boolean;
  className?: string;
}

const SIZES = {
  sm: { icon: 28, text: 'text-lg' },
  md: { icon: 40, text: 'text-2xl' },
  lg: { icon: 56, text: 'text-3xl' },
} as const;

/** Wireless i3 mark + OVMS Mate wordmark. See brand/ for the full brand kit. */
const BrandLogo: React.FC<BrandLogoProps> = ({
  size = 'md',
  showWordmark = true,
  className = '',
}) => {
  const { icon, text } = SIZES[size];
  return (
    <div className={`inline-flex items-center gap-2.5 ${className}`}>
      <img
        src="/logo.svg"
        alt=""
        width={icon}
        height={icon}
        className="shrink-0 rounded-xl"
      />
      {showWordmark && (
        <span className={`${text} font-black tracking-tight text-slate-100`}>
          OVMS<span className="font-medium text-blue-400 ml-1">Mate</span>
        </span>
      )}
    </div>
  );
};

export default BrandLogo;
