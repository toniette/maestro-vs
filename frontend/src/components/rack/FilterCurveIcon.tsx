import React from "react";
import type { EqBandFilterType, EqFilterSlope } from "../../types";

type CurveKind = "hpf" | "lpf" | EqBandFilterType;

interface FilterCurveIconProps {
  kind: CurveKind;
  slope?: EqFilterSlope;
  color?: string;
  inactive?: boolean;
}

function hpfPath(slope: EqFilterSlope): string {
  switch (slope) {
    case "6db":
      return "M1 11 L10 4 L21 4";
    case "12db":
    case "lr12":
      return "M2 11 Q6 11 8 7 Q9.5 4 12.5 4 L21 4";
    case "18db":
      return "M4 11 Q7 11 8.5 7.5 Q9.5 4 11.5 4 L21 4";
    case "24db":
    case "lr24":
      return "M6 11 Q8 11 9 7.5 Q9.8 4 11 4 L21 4";
    default:
      return "M2 11 Q6 11 8 7 Q9.5 4 12.5 4 L21 4";
  }
}

function lpfPath(slope: EqFilterSlope): string {
  switch (slope) {
    case "6db":
      return "M1 4 L12 4 L21 11";
    case "12db":
    case "lr12":
      return "M1 4 L9.5 4 Q12.5 4 14 7 Q16 11 20 11";
    case "18db":
      return "M1 4 L10.5 4 Q12.5 4 13.5 7.5 Q15 11 18 11";
    case "24db":
    case "lr24":
      return "M1 4 L11 4 Q12.2 4 13 7.5 Q14 11 16 11";
    default:
      return "M1 4 L9.5 4 Q12.5 4 14 7 Q16 11 20 11";
  }
}

export const FilterCurveIcon: React.FC<FilterCurveIconProps> = ({
  kind,
  slope = "12db",
  color = "#e2d6bc",
  inactive = false,
}) => {
  let d = "";
  if (kind === "hpf") d = hpfPath(slope);
  else if (kind === "lpf") d = lpfPath(slope);
  else if (kind === "bell") d = "M1 9 L5 9 Q8 9 11 3.5 Q14 9 17 9 L21 9";
  else if (kind === "low_shelf") d = "M1 4 L7 4 Q10 4 12 7 Q13.5 9.5 16 9.5 L21 9.5";
  else if (kind === "high_shelf") d = "M1 9.5 L6 9.5 Q8.5 9.5 10 7 Q12 4 15 4 L21 4";
  else d = "M1 4.5 L7.5 4.5 Q9.5 4.5 11 11.2 Q12.5 4.5 14.5 4.5 L21 4.5";

  return (
    <svg
      className={`filter-curve-icon ${inactive ? "is-inactive" : ""}`}
      viewBox="0 0 22 13"
      width={22}
      height={13}
      aria-hidden="true"
    >
      <line
        x1="1"
        y1="9"
        x2="21"
        y2="9"
        stroke="rgba(226, 214, 188, 0.16)"
        strokeWidth="0.7"
        strokeDasharray="1.5 1.5"
      />
      <path
        d={d}
        fill="none"
        stroke={inactive ? "#8a7d68" : color}
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
};
