import React from 'react'

export function BrandLogo({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M12 2.5L4.5 5.8V11.4C4.5 16.35 7.7 20.75 12 22C16.3 20.75 19.5 16.35 19.5 11.4V5.8L12 2.5Z"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M8.75 12.25L10.9 14.4L15.5 9.6"
        stroke="currentColor"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="18.5" cy="4.5" r="1.75" fill="currentColor" />
    </svg>
  )
}
