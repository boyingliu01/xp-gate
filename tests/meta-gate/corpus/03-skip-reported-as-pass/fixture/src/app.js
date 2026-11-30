// Planted defect (#800): nothing in this fixture can be measured by Gate 3
// (no lizard population problem here) -- the defect class is that a gate which
// could NOT evaluate anything still reported PASS instead of NOT_CHECKED/SKIP.
export const app = () => 1;
