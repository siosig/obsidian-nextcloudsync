// Conflict-option matrix — frontmatterStrategy=biggest-size slice (parallelizable file).
// Body strategy sweep (Auto 5 + Other 4 = 9 combos). Run the layer with `bash tests/docker/run.sh b1`; inside the runner,
// the five slices alone are selected with `pnpm test:b1 --concurrency 5 --only conflictMatrix`.
import { defineConflictMatrix } from '../support/conflictMatrix';
defineConflictMatrix('biggest-size');
