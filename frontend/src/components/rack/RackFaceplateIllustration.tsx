import React from "react";

export type RackIllustrationVariant = "multiband" | "gate" | "comp";

export interface RackFaceplateIllustrationProps {
  variant: RackIllustrationVariant;
  active?: boolean;
}

const RackFaceplateIllustrationInner: React.FC<RackFaceplateIllustrationProps> = ({
  variant,
  active = true,
}) => {
  return (
    <div
      className={`rack-basic-illustration is-${variant}${active ? " is-on" : " is-off"}`}
      aria-hidden="true"
    >
      <svg
        viewBox="0 0 180 54"
        width="100%"
        height="100%"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
      >
        {variant === "multiband" && (
          <>
            {/* Frequency baseline & crossover ticks */}
            <path
              d="M10 43 L170 43"
              stroke="rgba(242, 207, 98, 0.28)"
              strokeWidth="1"
              strokeLinecap="round"
            />
            <path
              d="M52 40 L52 46 M92 40 L92 46 M130 40 L130 46"
              stroke="rgba(242, 207, 98, 0.48)"
              strokeWidth="1"
              strokeLinecap="round"
            />
            {/* 4 interlocking continuous cursive crossover arches (Low / L-Mid / H-Mid / High) */}
            <path
              d="M12 43 C20 43 22 15 36 15 C50 15 52 43 62 43"
              stroke="#f2cf62"
              strokeWidth="1.8"
              strokeLinecap="round"
            />
            <path
              d="M44 43 C54 43 58 11 72 11 C86 11 90 43 102 43"
              stroke="#ffe89a"
              strokeWidth="1.65"
              strokeLinecap="round"
              strokeOpacity="0.92"
            />
            <path
              d="M82 43 C94 43 96 14 111 14 C126 14 128 43 140 43"
              stroke="#f2cf62"
              strokeWidth="1.65"
              strokeLinecap="round"
              strokeOpacity="0.88"
            />
            <path
              d="M120 43 C130 43 136 17 151 17 C163 17 166 36 170 43"
              stroke="#fff4c4"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeOpacity="0.82"
            />
            {/* Harmonic crest dots & calligraphic underline */}
            <circle cx="36" cy="11.5" r="1.4" fill="#ffe89a" />
            <circle cx="72" cy="7.5" r="1.4" fill="#fff4c4" />
            <circle cx="111" cy="10.5" r="1.4" fill="#ffe89a" />
            <circle cx="151" cy="13.5" r="1.4" fill="#fff4c4" />
            <path
              d="M18 48 C56 51 124 45 164 48"
              stroke="rgba(255, 232, 154, 0.36)"
              strokeWidth="0.95"
              strokeLinecap="round"
            />
          </>
        )}

        {variant === "gate" && (
          <>
            {/* Center axis */}
            <path
              d="M10 34 L170 34"
              stroke="rgba(226, 237, 245, 0.22)"
              strokeWidth="0.9"
              strokeLinecap="round"
            />
            {/* Neve-red threshold reference line */}
            <path
              d="M10 24 L170 24"
              stroke="#e36c62"
              strokeWidth="1.15"
              strokeDasharray="4 3"
              strokeLinecap="round"
            />
            {/* Gated quiet floor -> sharp musical transient -> clean decay below threshold */}
            <path
              d="M10 34 C20 34 26 33.4 36 33.6 C44 33.8 49 34 54 34 C58 34 62 12 67 9 C71 6.5 75 41 80 34 C84 28 89 15 95 16 C100 17 104 37 110 34 C116 31 121 26 127 29 C133 32 138 34 146 34 C154 34 162 33.6 170 34"
              stroke="#f4f8fb"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            {/* Smooth sky-blue gate envelope ribbon */}
            <path
              d="M12 41 C32 41 50 40 57 30 C64 19 67 6 77 7 C92 8 108 12 122 25 C132 34 146 40 168 41"
              stroke="#8fb7d4"
              strokeWidth="1.35"
              strokeLinecap="round"
              strokeOpacity="0.88"
            />
            <circle cx="67" cy="9" r="2" fill="#e36c62" />
            <path
              d="M16 46 C54 49 124 46 164 47"
              stroke="rgba(143, 183, 212, 0.34)"
              strokeWidth="0.9"
              strokeLinecap="round"
            />
          </>
        )}

        {variant === "comp" && (
          <>
            {/* Center axis */}
            <path
              d="M10 27 L170 27"
              stroke="rgba(23, 21, 18, 0.22)"
              strokeWidth="0.9"
              strokeLinecap="round"
            />
            {/* LA-2A crimson threshold ceiling & subtle floor */}
            <path
              d="M10 17.5 L170 17.5"
              stroke="#a63226"
              strokeWidth="1.05"
              strokeDasharray="3.5 3"
              strokeLinecap="round"
            />
            <path
              d="M10 36.5 L170 36.5"
              stroke="#a63226"
              strokeWidth="0.95"
              strokeDasharray="3.5 3"
              strokeOpacity="0.48"
              strokeLinecap="round"
            />
            {/* Smooth converging optical leveling envelope ribbons */}
            <path
              d="M24 14 C34 5.5 54 6 70 13 C82 18 96 17.5 168 17.5"
              stroke="#524a3e"
              strokeWidth="1.2"
              strokeOpacity="0.82"
              strokeLinecap="round"
            />
            <path
              d="M24 40 C34 48.5 54 48 70 41 C82 36 96 36.5 168 36.5"
              stroke="#524a3e"
              strokeWidth="1.2"
              strokeOpacity="0.82"
              strokeLinecap="round"
            />
            {/* Continuous C1-smooth cursive audio waveform: tall uneven peaks -> leveled corridor */}
            <path
              d="M12 27 C14.5 27 15.5 22.5 18.5 22.5 C21.5 22.5 22.5 31.5 25.5 31.5 C29 31.5 30.5 7 34.5 7 C38.5 7 40 46.5 44.5 46.5 C49 46.5 50.5 10.5 54.5 10.5 C58.5 10.5 60 40.5 64 40.5 C67.5 40.5 69 22.5 72.5 22.5 C76 22.5 77.5 31.5 81 31.5 C84.5 31.5 86 27 89 27 C92 27 93.5 18.5 97.5 18.5 C101.5 18.5 103 35.5 107.5 35.5 C112 35.5 113.5 18.5 117.5 18.5 C121.5 18.5 123 35.5 127.5 35.5 C132 35.5 133.5 19 137.5 19 C141.5 19 143 35 147.5 35 C151.5 35 153 19.5 157 19.5 C161 19.5 163 27 168 27"
              stroke="#161411"
              strokeWidth="1.85"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            {/* LA-2A ruby pinch/threshold marker dot at the knee entry */}
            <circle cx="89" cy="17.5" r="2" fill="#a63226" />
          </>
        )}
      </svg>
    </div>
  );
};

export const RackFaceplateIllustration = React.memo(RackFaceplateIllustrationInner);
RackFaceplateIllustration.displayName = "RackFaceplateIllustration";
