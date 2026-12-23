// Example blocks: eval inputs, gallery entries and the runtime's test corpus.
import beforeAfter from "./beforeAfter.ts";
import diffExplain from "./diffExplain.ts";
import focusTimer from "./focusTimer.ts";
import libraryChoice from "./libraryChoice.ts";
import migrationPlan from "./migrationPlan.ts";
import pairPhone from "./pairPhone.ts";
import prReview from "./prReview.ts";
import recipeScaler from "./recipeScaler.ts";
import runsChart from "./runsChart.ts";
import setupStepper from "./setupStepper.ts";
import shotRounds from "./shotRounds.ts";
import sunsetBearing from "./sunsetBearing.ts";
import testDurations from "./testDurations.ts";
import timezoneOverlap from "./timezoneOverlap.ts";
import weatherCompare from "./weatherCompare.ts";

export interface UiFixture {
  name: string;
  source: string;
}

export const UI_FIXTURES: readonly UiFixture[] = [
  { name: "runs-chart", source: runsChart },
  { name: "recipe-scaler", source: recipeScaler },
  { name: "timezone-overlap", source: timezoneOverlap },
  { name: "weather-compare", source: weatherCompare },
  { name: "setup-stepper", source: setupStepper },
  { name: "sunset-bearing", source: sunsetBearing },
  { name: "diff-explain", source: diffExplain },
  { name: "library-choice", source: libraryChoice },
  { name: "migration-plan", source: migrationPlan },
  { name: "test-durations", source: testDurations },
  { name: "pr-review", source: prReview },
  { name: "focus-timer", source: focusTimer },
  { name: "before-after", source: beforeAfter },
  { name: "shot-rounds", source: shotRounds },
  { name: "pair-phone", source: pairPhone },
];
