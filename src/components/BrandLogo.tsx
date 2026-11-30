interface BrandLogoProps {
  className?: string;
}

export function BrandLogo({ className = 'h-7 w-7' }: BrandLogoProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 64 64"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <rect width="64" height="64" rx="16" className="fill-[#0F1115] dark:fill-[#1A1D24]" />
      <rect
        x="1"
        y="1"
        width="62"
        height="62"
        rx="15"
        stroke="url(#zd-border)"
        strokeWidth="1.5"
        strokeOpacity="0.45"
      />
      <path
        d="M32 13C32 13 18 28.4 18 38.5C18 46.232 24.268 52.5 32 52.5C39.732 52.5 46 46.232 46 38.5C46 28.4 32 13 32 13Z"
        fill="url(#zd-drop)"
      />
      <path
        d="M32 21.5C32 21.5 24 31.2 24 38C24 42.418 27.582 46 32 46C36.418 46 40 42.418 40 38C40 31.2 32 21.5 32 21.5Z"
        fill="#0B0C0F"
        fillOpacity="0.32"
      />
      <circle cx="32" cy="38.5" r="4.25" fill="#10B981" />
      <defs>
        <linearGradient id="zd-drop" x1="18" y1="13" x2="46" y2="52.5" gradientUnits="userSpaceOnUse">
          <stop stopColor="#3B82F6" />
          <stop offset="1" stopColor="#10B981" />
        </linearGradient>
        <linearGradient id="zd-border" x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
          <stop stopColor="#FFFFFF" />
          <stop offset="1" stopColor="#3B82F6" />
        </linearGradient>
      </defs>
    </svg>
  );
}
