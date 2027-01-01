# Content-rights register

**Purpose.** This register lists one row per title in the catalog that ships from this repo. It is the
place where the owner records the legal basis for each title's derivative learning content and its
cover (App Store Guideline 5.2; NL-app-store-submission-13; OD-22). It is a register, not an opinion.
It claims nothing about any title's rights beyond the status recorded in its row.

**Row set.** One row per id in the union of two sources:

- `lib/books-catalog.metadata.json` (each entry's `id`), and
- `book-packages/*.v21.json` (each file name without `.v21.json`).

`tests/content-rights-register.test.ts` pins the row set to that union exactly. Adding a title to either
source without a row here fails the test, and so does deleting a row.

**Not covered: the published S3 catalog.** The live catalog is also served from S3. The S3 catalog is
not enumerable offline, so its titles cannot be checked from the repo. Some of them may be missing
here. The owner reconciles the S3 catalog against this register before W9 (store submission).

**Legal-basis status** (closed set; the test rejects any other value):

| status | meaning |
|---|---|
| `UNRESOLVED` | The default. No evidence is on file. Every row starts here. |
| `LICENSED` | A written licence from the rights holder is on file. |
| `LEGAL_REVIEW_CLEARED` | Counsel reviewed the derivative content and cleared it in writing. |
| `PUBLIC_DOMAIN` | The source work is in the public domain in the launch storefronts, with the basis on file. |
| `WITHDRAWN` | The title is to be removed from the catalog. |

**Evidence reference.** This column says where the evidence is filed, as a document id, path or
ticket. `none` means nothing is on file. Any status other than `UNRESOLVED` must name evidence (the
test enforces this).

**Cover source.** This column names the repo files that the UI's cover chain finds for the title
(`lib/book-covers.ts` `getBookCoverCandidates`, under `public/`). If none of them exists, it says
`no repo cover file`. It records which file ships, not where the file came from. The repo records no
per-file provenance or licence for covers. `public/book-covers/README.md` notes that the catalog covers
were originally shipped as traced SVGs.

**Covers in the API.** The catalog answers send a stored cover (`coverImage`) only for the ids listed in
`app/app/api/book/_lib/library-catalog.ts`. An id may be on that list only when its row here has the
status `LICENSED`, `LEGAL_REVIEW_CLEARED` or `PUBLIC_DOMAIN` and names its evidence (the test enforces
this). For every other title the iOS app shows its generated cover. The website uses the files
in the cover-source column first, so there the list matters only for a title without a repo cover file.

**Current state.** Every row is `UNRESOLVED` with evidence `none`. The list of titles
with a cleared cover is empty. A title is added to the list only together with its evidence in this
register.

## Register

| book id | title | legal-basis status | evidence reference | cover source |
|---|---|---|---|---|
| `100m-offers` | $100M Offers (Alex Hormozi) | `UNRESOLVED` | none | `public/book-covers/100m-offers.avif`, `public/book-covers/100m-offers.webp` |
| `12-rules-for-life` | 12 Rules for Life (Jordan B. Peterson) | `UNRESOLVED` | none | `public/book-covers/12-rules-for-life.avif`, `public/book-covers/12-rules-for-life.webp` |
| `a-guide-to-the-good-life` | A Guide to the Good Life (William B. Irvine) | `UNRESOLVED` | none | `public/book-covers/a-guide-to-the-good-life.avif`, `public/book-covers/a-guide-to-the-good-life.webp` |
| `a-random-walk-down-wall-street` | A Random Walk Down Wall Street (Burton G. Malkiel) | `UNRESOLVED` | none | `public/book-covers/a-random-walk-down-wall-street.avif`, `public/book-covers/a-random-walk-down-wall-street.webp` |
| `adult-children-of-emotionally-immature-parents` | Adult Children of Emotionally Immature Parents (Lindsay C. Gibson) | `UNRESOLVED` | none | `public/book-covers/adult-children-of-emotionally-immature-parents.avif`, `public/book-covers/adult-children-of-emotionally-immature-parents.webp` |
| `algorithms-to-live-by` | Algorithms to Live By (Brian Christian and Tom Griffiths) | `UNRESOLVED` | none | `public/book-covers/algorithms-to-live-by.avif`, `public/book-covers/algorithms-to-live-by.webp` |
| `all-about-love` | All About Love (bell hooks) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `antifragile` | Antifragile: Things That Gain from Disorder (Nassim Nicholas Taleb) | `UNRESOLVED` | none | `public/book-covers/antifragile.avif`, `public/book-covers/antifragile.webp` |
| `atomic-habits` | Atomic Habits (James Clear) | `UNRESOLVED` | none | `public/book-covers/atomic-habits.avif`, `public/book-covers/atomic-habits.webp` |
| `attached` | Attached (Amir Levine and Rachel Heller) | `UNRESOLVED` | none | `public/book-covers/attached.avif`, `public/book-covers/attached.webp` |
| `bargaining-for-advantage` | Bargaining for Advantage (G. Richard Shell) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `behave` | Behave: The Biology of Humans at Our Best and Worst (Robert M. Sapolsky) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `blink` | Blink (Malcolm Gladwell) | `UNRESOLVED` | none | `public/book-covers/blink.avif`, `public/book-covers/blink.webp` |
| `blue-ocean-strategy` | Blue Ocean Strategy (W. Chan Kim; Renée Mauborgne) | `UNRESOLVED` | none | `public/book-covers/blue-ocean-strategy.avif`, `public/book-covers/blue-ocean-strategy.webp` |
| `boundaries` | Boundaries (Henry Cloud and John Townsend) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `breath` | Breath (James Nestor) | `UNRESOLVED` | none | `public/book-covers/breath.avif`, `public/book-covers/breath.webp` |
| `building-a-second-brain` | Building a Second Brain (Tiago Forte) | `UNRESOLVED` | none | `public/book-covers/building-a-second-brain.avif`, `public/book-covers/building-a-second-brain.webp` |
| `building-a-storybrand` | Building a StoryBrand (Donald Miller) | `UNRESOLVED` | none | `public/book-covers/building-a-storybrand.avif`, `public/book-covers/building-a-storybrand.webp` |
| `built-to-last` | Built to Last: Successful Habits of Visionary Companies (Jim Collins; Jerry I. Porras) | `UNRESOLVED` | none | `public/book-covers/built-to-last.avif`, `public/book-covers/built-to-last.webp` |
| `burnout` | Burnout (Emily Nagoski and Amelia Nagoski) | `UNRESOLVED` | none | `public/book-covers/burnout.avif`, `public/book-covers/burnout.webp` |
| `buy-back-your-time` | Buy Back Your Time (Dan Martell) | `UNRESOLVED` | none | `public/book-covers/buy-back-your-time.avif`, `public/book-covers/buy-back-your-time.webp` |
| `captivate` | Captivate (Vanessa Van Edwards) | `UNRESOLVED` | none | `public/book-covers/captivate.avif`, `public/book-covers/captivate.webp` |
| `chatter` | Chatter (Ethan Kross) | `UNRESOLVED` | none | `public/book-covers/chatter.avif`, `public/book-covers/chatter.webp` |
| `clear-thinking` | Clear Thinking (Shane Parrish) | `UNRESOLVED` | none | `public/book-covers/clear-thinking.avif`, `public/book-covers/clear-thinking.webp` |
| `competing-against-luck` | Competing Against Luck (Clayton M. Christensen) | `UNRESOLVED` | none | `public/book-covers/competing-against-luck.avif`, `public/book-covers/competing-against-luck.webp` |
| `contagious` | Contagious (Jonah Berger) | `UNRESOLVED` | none | `public/book-covers/contagious.avif`, `public/book-covers/contagious.webp` |
| `courage-is-calling` | Courage Is Calling (Ryan Holiday) | `UNRESOLVED` | none | `public/book-covers/courage-is-calling.avif`, `public/book-covers/courage-is-calling.webp` |
| `creativity-inc` | Creativity, Inc. (Ed Catmull and Amy Wallace) | `UNRESOLVED` | none | `public/book-covers/creativity-inc.avif`, `public/book-covers/creativity-inc.webp` |
| `crossing-the-chasm` | Crossing the Chasm (Geoffrey A. Moore) | `UNRESOLVED` | none | `public/book-covers/crossing-the-chasm.avif`, `public/book-covers/crossing-the-chasm.webp` |
| `crucial-conversations` | Crucial Conversations: Tools for Talking When Stakes Are High (Joseph Grenny, Kerry Patterson, Ron McMillan, Al Switzler, Emily Gregory) | `UNRESOLVED` | none | `public/book-covers/crucial-conversations.avif`, `public/book-covers/crucial-conversations.webp` |
| `cues` | Cues (Vanessa Van Edwards) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `dare-to-lead` | Dare to Lead (Brené Brown) | `UNRESOLVED` | none | `public/book-covers/dare-to-lead.avif`, `public/book-covers/dare-to-lead.webp` |
| `daring-greatly` | Daring Greatly (Brené Brown) | `UNRESOLVED` | none | `public/book-covers/daring-greatly.avif`, `public/book-covers/daring-greatly.webp` |
| `decisive` | Decisive: How to Make Better Choices in Life and Work (Chip Heath & Dan Heath) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `deep-work` | Deep Work (Cal Newport) | `UNRESOLVED` | none | `public/book-covers/deep-work.avif`, `public/book-covers/deep-work.webp` |
| `die-with-zero` | Die With Zero (Bill Perkins) | `UNRESOLVED` | none | `public/book-covers/die-with-zero.avif`, `public/book-covers/die-with-zero.webp` |
| `difficult-conversations` | Difficult Conversations: How to Discuss What Matters Most (Douglas Stone, Bruce Patton, Sheila Heen) | `UNRESOLVED` | none | `public/book-covers/difficult-conversations.avif`, `public/book-covers/difficult-conversations.webp` |
| `digital-minimalism` | Digital Minimalism (Cal Newport) | `UNRESOLVED` | none | `public/book-covers/digital-minimalism.avif`, `public/book-covers/digital-minimalism.webp` |
| `discipline-is-destiny` | Discipline Is Destiny (Ryan Holiday) | `UNRESOLVED` | none | `public/book-covers/discipline-is-destiny.avif`, `public/book-covers/discipline-is-destiny.webp` |
| `discourses-and-enchiridion` | Discourses and Enchiridion (Epictetus) | `UNRESOLVED` | none | `public/book-covers/discourses-and-enchiridion.avif`, `public/book-covers/discourses-and-enchiridion.webp` |
| `do-hard-things` | Do Hard Things (Steve Magness) | `UNRESOLVED` | none | `public/book-covers/do-hard-things.avif`, `public/book-covers/do-hard-things.webp` |
| `dopamine-nation` | Dopamine Nation (Anna Lembke, MD) | `UNRESOLVED` | none | `public/book-covers/dopamine-nation.avif`, `public/book-covers/dopamine-nation.webp` |
| `drive` | Drive (Daniel H. Pink) | `UNRESOLVED` | none | `public/book-covers/drive.avif`, `public/book-covers/drive.webp` |
| `eat-that-frog` | Eat That Frog! (Brian Tracy) | `UNRESOLVED` | none | `public/book-covers/eat-that-frog.avif`, `public/book-covers/eat-that-frog.webp` |
| `effortless` | Effortless (Greg McKeown) | `UNRESOLVED` | none | `public/book-covers/effortless.avif`, `public/book-covers/effortless.webp` |
| `ego-is-the-enemy` | Ego Is the Enemy (Ryan Holiday) | `UNRESOLVED` | none | `public/book-covers/ego-is-the-enemy.avif`, `public/book-covers/ego-is-the-enemy.webp` |
| `emotional-agility` | Emotional Agility (Susan David) | `UNRESOLVED` | none | `public/book-covers/emotional-agility.avif`, `public/book-covers/emotional-agility.webp` |
| `emotional-intelligence` | Emotional Intelligence: Why It Can Matter More Than IQ (Daniel Goleman) | `UNRESOLVED` | none | `public/book-covers/emotional-intelligence.avif`, `public/book-covers/emotional-intelligence.webp` |
| `essentialism` | Essentialism (Greg McKeown) | `UNRESOLVED` | none | `public/book-covers/essentialism.avif`, `public/book-covers/essentialism.webp` |
| `everything-is-fcked` | Everything Is F\*cked (Mark Manson) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `execution` | Execution: The Discipline of Getting Things Done (Larry Bossidy and Ram Charan) | `UNRESOLVED` | none | `public/book-covers/execution.avif`, `public/book-covers/execution.webp` |
| `exercised` | Exercised (Daniel E. Lieberman) | `UNRESOLVED` | none | `public/book-covers/exercised.avif`, `public/book-covers/exercised.webp` |
| `extreme-ownership` | Extreme Ownership (Jocko Willink, Leif Babin) | `UNRESOLVED` | none | `public/book-covers/extreme-ownership.avif`, `public/book-covers/extreme-ownership.webp` |
| `factfulness` | Factfulness (Hans Rosling, Ola Rosling, Anna Rosling Rönnlund) | `UNRESOLVED` | none | `public/book-covers/factfulness.avif`, `public/book-covers/factfulness.webp` |
| `feel-good-productivity` | Feel-Good Productivity (Ali Abdaal) | `UNRESOLVED` | none | `public/book-covers/feel-good-productivity.avif`, `public/book-covers/feel-good-productivity.webp` |
| `feeling-good` | Feeling Good (David D. Burns) | `UNRESOLVED` | none | `public/book-covers/feeling-good.avif`, `public/book-covers/feeling-good.webp` |
| `fight-right` | Fight Right (Julie Schwartz Gottman and John Gottman) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `first-things-first` | First Things First (Stephen R. Covey, A. Roger Merrill and Rebecca R. Merrill) | `UNRESOLVED` | none | `public/book-covers/first-things-first.avif`, `public/book-covers/first-things-first.webp` |
| `flow` | Flow: The Psychology of Optimal Experience (Mihaly Csikszentmihalyi) | `UNRESOLVED` | none | `public/book-covers/flow.avif`, `public/book-covers/flow.webp` |
| `fooled-by-randomness` | Fooled by Randomness: The Hidden Role of Chance in Life and in the Markets (Nassim Nicholas Taleb) | `UNRESOLVED` | none | `public/book-covers/fooled-by-randomness.avif`, `public/book-covers/fooled-by-randomness.webp` |
| `four-thousand-weeks` | Four Thousand Weeks (Oliver Burkeman) | `UNRESOLVED` | none | `public/book-covers/four-thousand-weeks.avif`, `public/book-covers/four-thousand-weeks.webp` |
| `games-people-play` | Games People Play (Eric Berne) | `UNRESOLVED` | none | `public/book-covers/games-people-play.avif`, `public/book-covers/games-people-play.webp` |
| `getting-past-no` | Getting Past No (William Ury) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `getting-the-love-you-want` | Getting the Love You Want (Harville Hendrix and Helen LaKelly Hunt) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `getting-things-done` | Getting Things Done (David Allen) | `UNRESOLVED` | none | `public/book-covers/getting-things-done.avif`, `public/book-covers/getting-things-done.webp` |
| `getting-to-yes` | Getting to Yes (Roger Fisher, William Ury and Bruce Patton) | `UNRESOLVED` | none | `public/book-covers/getting-to-yes.avif`, `public/book-covers/getting-to-yes.webp` |
| `give-and-take` | Give and Take (Adam Grant) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `good-habits-bad-habits` | Good Habits, Bad Habits (Wendy Wood) | `UNRESOLVED` | none | `public/book-covers/good-habits-bad-habits.avif`, `public/book-covers/good-habits-bad-habits.webp` |
| `good-inside` | Good Inside (Becky Kennedy) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `good-strategy-bad-strategy` | Good Strategy / Bad Strategy (Richard Rumelt) | `UNRESOLVED` | none | `public/book-covers/good-strategy-bad-strategy.avif`, `public/book-covers/good-strategy-bad-strategy.webp` |
| `good-to-great` | Good to Great (Jim Collins) | `UNRESOLVED` | none | `public/book-covers/good-to-great.avif`, `public/book-covers/good-to-great.webp` |
| `grit` | Grit: The Power of Passion and Perseverance (Angela Duckworth) | `UNRESOLVED` | none | `public/book-covers/grit.avif`, `public/book-covers/grit.webp` |
| `high-output-management` | High Output Management (Andrew S. Grove) | `UNRESOLVED` | none | `public/book-covers/high-output-management.avif`, `public/book-covers/high-output-management.webp` |
| `hold-me-tight` | Hold Me Tight (Sue Johnson) | `UNRESOLVED` | none | `public/book-covers/hold-me-tight.avif`, `public/book-covers/hold-me-tight.webp` |
| `hooked` | Hooked (Nir Eyal) | `UNRESOLVED` | none | `public/book-covers/hooked.avif`, `public/book-covers/hooked.webp` |
| `how-minds-change` | How Minds Change (David McRaney) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `how-to-change` | How to Change (Katy Milkman) | `UNRESOLVED` | none | `public/book-covers/how-to-change.avif`, `public/book-covers/how-to-change.webp` |
| `how-to-know-a-person` | How to Know a Person (David Brooks) | `UNRESOLVED` | none | `public/book-covers/how-to-know-a-person.avif`, `public/book-covers/how-to-know-a-person.webp` |
| `how-to-lie-with-statistics` | How to Lie with Statistics (Darrell Huff) | `UNRESOLVED` | none | `public/book-covers/how-to-lie-with-statistics.avif`, `public/book-covers/how-to-lie-with-statistics.webp` |
| `how-to-read-a-book` | How to Read a Book (Mortimer J. Adler and Charles Van Doren) | `UNRESOLVED` | none | `public/book-covers/how-to-read-a-book.avif`, `public/book-covers/how-to-read-a-book.webp` |
| `how-to-talk-so-kids-will-listen` | How to Talk So Kids Will Listen & Listen So Kids Will Talk (Adele Faber and Elaine Mazlish) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `how-to-talk-to-anyone` | How to Talk to Anyone: 92 Little Tricks for Big Success in Relationships (Leil Lowndes) | `UNRESOLVED` | none | `public/book-covers/how-to-talk-to-anyone.avif`, `public/book-covers/how-to-talk-to-anyone.webp` |
| `how-to-think-like-a-roman-emperor` | How to Think Like a Roman Emperor (Donald Robertson) | `UNRESOLVED` | none | `public/book-covers/how-to-think-like-a-roman-emperor.avif`, `public/book-covers/how-to-think-like-a-roman-emperor.webp` |
| `how-to-win-friends-and-influence-people` | How to Win Friends and Influence People (Dale Carnegie) | `UNRESOLVED` | none | `public/book-covers/how-to-win-friends-and-influence-people.avif`, `public/book-covers/how-to-win-friends-and-influence-people.webp` |
| `hyperfocus` | Hyperfocus: How to Be More Productive in a World of Distraction (Chris Bailey) | `UNRESOLVED` | none | `public/book-covers/hyperfocus.avif`, `public/book-covers/hyperfocus.webp` |
| `i-will-teach-you-to-be-rich` | I Will Teach You to Be Rich (Ramit Sethi) | `UNRESOLVED` | none | `public/book-covers/i-will-teach-you-to-be-rich.avif`, `public/book-covers/i-will-teach-you-to-be-rich.webp` |
| `indistractable` | Indistractable (Nir Eyal) | `UNRESOLVED` | none | `public/book-covers/indistractable.avif`, `public/book-covers/indistractable.webp` |
| `influence` | Influence, New and Expanded: The Psychology of Persuasion (Robert B. Cialdini, PhD) | `UNRESOLVED` | none | `public/book-covers/influence.avif`, `public/book-covers/influence.webp` |
| `just-listen` | Just Listen (Mark Goulston) | `UNRESOLVED` | none | `public/book-covers/just-listen.avif`, `public/book-covers/just-listen.webp` |
| `leaders-eat-last` | Leaders Eat Last (Simon Sinek) | `UNRESOLVED` | none | `public/book-covers/leaders-eat-last.avif`, `public/book-covers/leaders-eat-last.webp` |
| `learned-optimism` | Learned Optimism (Martin E. P. Seligman) | `UNRESOLVED` | none | `public/book-covers/learned-optimism.avif`, `public/book-covers/learned-optimism.webp` |
| `letters-from-a-stoic` | Letters from a Stoic (Seneca) | `UNRESOLVED` | none | `public/book-covers/letters-from-a-stoic.avif`, `public/book-covers/letters-from-a-stoic.webp` |
| `limitless` | Limitless (Jim Kwik) | `UNRESOLVED` | none | `public/book-covers/limitless.avif`, `public/book-covers/limitless.webp` |
| `made-to-stick` | Made to Stick: Why Some Ideas Survive and Others Die (Chip Heath, Dan Heath) | `UNRESOLVED` | none | `public/book-covers/made-to-stick.avif`, `public/book-covers/made-to-stick.webp` |
| `magic-words` | Magic Words (Jonah Berger) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `make-it-stick` | Make It Stick (Peter C. Brown; Henry L. Roediger III; Mark A. McDaniel) | `UNRESOLVED` | none | `public/book-covers/make-it-stick.avif`, `public/book-covers/make-it-stick.webp` |
| `make-time` | Make Time (Jake Knapp and John Zeratsky) | `UNRESOLVED` | none | `public/book-covers/make-time.avif`, `public/book-covers/make-time.webp` |
| `mans-search-for-meaning` | Man's Search for Meaning (Viktor E. Frankl) | `UNRESOLVED` | none | `public/book-covers/mans-search-for-meaning.avif`, `public/book-covers/mans-search-for-meaning.webp` |
| `mastery` | Mastery (Robert Greene) | `UNRESOLVED` | none | `public/book-covers/mastery.avif`, `public/book-covers/mastery.webp` |
| `mating-in-captivity` | Mating in Captivity (Esther Perel) | `UNRESOLVED` | none | `public/book-covers/mating-in-captivity.avif`, `public/book-covers/mating-in-captivity.webp` |
| `measure-what-matters` | Measure What Matters (John Doerr) | `UNRESOLVED` | none | `public/book-covers/measure-what-matters.avif`, `public/book-covers/measure-what-matters.webp` |
| `meditations` | Meditations (Marcus Aurelius) | `UNRESOLVED` | none | `public/book-covers/meditations.avif`, `public/book-covers/meditations.webp` |
| `mindset` | Mindset (Carol S. Dweck) | `UNRESOLVED` | none | `public/book-covers/mindset.avif`, `public/book-covers/mindset.webp` |
| `misbehaving` | Misbehaving (Richard H. Thaler) | `UNRESOLVED` | none | `public/book-covers/misbehaving.avif`, `public/book-covers/misbehaving.webp` |
| `mistakes-were-made-but-not-by-me` | Mistakes Were Made (but Not by Me) (Carol Tavris; Elliot Aronson) | `UNRESOLVED` | none | `public/book-covers/mistakes-were-made-but-not-by-me.avif`, `public/book-covers/mistakes-were-made-but-not-by-me.webp` |
| `moonwalking-with-einstein` | Moonwalking with Einstein (Joshua Foer) | `UNRESOLVED` | none | `public/book-covers/moonwalking-with-einstein.avif`, `public/book-covers/moonwalking-with-einstein.webp` |
| `multipliers` | Multipliers, Revised and Updated (Liz Wiseman) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `never-eat-alone` | Never Eat Alone (Keith Ferrazzi) | `UNRESOLVED` | none | `public/book-covers/never-eat-alone.avif`, `public/book-covers/never-eat-alone.webp` |
| `never-split-the-difference` | Never Split the Difference: Negotiating as if Your Life Depended on It (Chris Voss, Tahl Raz) | `UNRESOLVED` | none | `public/book-covers/never-split-the-difference.avif`, `public/book-covers/never-split-the-difference.webp` |
| `nicomachean-ethics` | Nicomachean Ethics (Aristotle) | `UNRESOLVED` | none | `public/book-covers/nicomachean-ethics.avif`, `public/book-covers/nicomachean-ethics.webp` |
| `noise` | Noise: A Flaw in Human Judgment (Daniel Kahneman, Olivier Sibony, Cass R. Sunstein) | `UNRESOLVED` | none | `public/book-covers/noise.avif`, `public/book-covers/noise.webp` |
| `nonviolent-communication` | Nonviolent Communication (Marshall B. Rosenberg) | `UNRESOLVED` | none | `public/book-covers/nonviolent-communication.avif`, `public/book-covers/nonviolent-communication.webp` |
| `nudge` | Nudge: Improving Decisions about Health, Wealth, and Happiness (Richard H. Thaler and Cass R. Sunstein) | `UNRESOLVED` | none | `public/book-covers/nudge.avif`, `public/book-covers/nudge.webp` |
| `on-becoming-a-person` | On Becoming a Person (Carl Rogers) | `UNRESOLVED` | none | `public/book-covers/on-becoming-a-person.avif`, `public/book-covers/on-becoming-a-person.webp` |
| `on-writing-well` | On Writing Well (William Zinsser) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `one-up-on-wall-street` | One Up on Wall Street (Peter Lynch and John Rothchild) | `UNRESOLVED` | none | `public/book-covers/one-up-on-wall-street.avif`, `public/book-covers/one-up-on-wall-street.webp` |
| `option-b` | Option B (Sheryl Sandberg and Adam Grant) | `UNRESOLVED` | none | `public/book-covers/option-b.avif`, `public/book-covers/option-b.webp` |
| `outliers` | Outliers (Malcolm Gladwell) | `UNRESOLVED` | none | `public/book-covers/outliers.avif`, `public/book-covers/outliers.webp` |
| `outlive` | Outlive (Peter Attia and Bill Gifford) | `UNRESOLVED` | none | `public/book-covers/outlive.avif`, `public/book-covers/outlive.webp` |
| `peak` | Peak (Anders Ericsson, Robert Pool) | `UNRESOLVED` | none | `public/book-covers/peak.avif`, `public/book-covers/peak.webp` |
| `pitch-anything` | Pitch-Anything (Oren Klaff) | `UNRESOLVED` | none | `public/book-covers/pitch-anything.avif`, `public/book-covers/pitch-anything.webp` |
| `platonic` | Platonic (Marisa G. Franco) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `playing-to-win` | Playing to Win (A.G. Lafley and Roger L. Martin) | `UNRESOLVED` | none | `public/book-covers/playing-to-win.avif`, `public/book-covers/playing-to-win.webp` |
| `poor-charlies-almanack` | Poor Charlie's Almanack (Charles T. Munger and Peter D. Kaufman) | `UNRESOLVED` | none | `public/book-covers/poor-charlies-almanack.avif`, `public/book-covers/poor-charlies-almanack.webp` |
| `positioning` | Positioning (Al Ries and Jack Trout) | `UNRESOLVED` | none | `public/book-covers/positioning.avif`, `public/book-covers/positioning.webp` |
| `pre-suasion` | Pre-Suasion (Robert Cialdini) | `UNRESOLVED` | none | `public/book-covers/pre-suasion.avif`, `public/book-covers/pre-suasion.webp` |
| `predictably-irrational` | Predictably Irrational (Dan Ariely) | `UNRESOLVED` | none | `public/book-covers/predictably-irrational.avif`, `public/book-covers/predictably-irrational.webp` |
| `presence` | Presence (Amy Cuddy) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `principles` | Principles (Ray Dalio) | `UNRESOLVED` | none | `public/book-covers/principles.avif`, `public/book-covers/principles.webp` |
| `quiet` | Quiet: The Power of Introverts in a World That Can't Stop Talking (Susan Cain) | `UNRESOLVED` | none | `public/book-covers/quiet.avif`, `public/book-covers/quiet.webp` |
| `quit` | Quit (Annie Duke) | `UNRESOLVED` | none | `public/book-covers/quit.avif`, `public/book-covers/quit.webp` |
| `radical-candor` | Radical Candor (Kim Scott) | `UNRESOLVED` | none | `public/book-covers/radical-candor.avif`, `public/book-covers/radical-candor.webp` |
| `range` | Range (David Epstein) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `rework` | Rework (Jason Fried and David Heinemeier Hansson) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `rich-dad-poor-dad` | Rich Dad Poor Dad (Robert T. Kiyosaki) | `UNRESOLVED` | none | `public/book-covers/rich-dad-poor-dad.avif`, `public/book-covers/rich-dad-poor-dad.webp` |
| `same-as-ever` | Same as Ever (Morgan Housel) | `UNRESOLVED` | none | `public/book-covers/same-as-ever.avif`, `public/book-covers/same-as-ever.webp` |
| `seeking-wisdom` | Seeking Wisdom: From Darwin to Munger (Peter Bevelin) | `UNRESOLVED` | none | `public/book-covers/seeking-wisdom.avif`, `public/book-covers/seeking-wisdom.webp` |
| `self-compassion` | Self-Compassion (Kristin Neff) | `UNRESOLVED` | none | `public/book-covers/self-compassion.avif`, `public/book-covers/self-compassion.webp` |
| `set-boundaries-find-peace` | Set Boundaries, Find Peace (Nedra Glover Tawwab) | `UNRESOLVED` | none | `public/book-covers/set-boundaries-find-peace.avif`, `public/book-covers/set-boundaries-find-peace.webp` |
| `seven-powers` | 7 Powers: The Foundations of Business Strategy (Hamilton Helmer) | `UNRESOLVED` | none | `public/book-covers/seven-powers.avif`, `public/book-covers/seven-powers.webp` |
| `skin-in-the-game` | Skin in the Game: Hidden Asymmetries in Daily Life (Nassim Nicholas Taleb) | `UNRESOLVED` | none | `public/book-covers/skin-in-the-game.avif`, `public/book-covers/skin-in-the-game.webp` |
| `slow-productivity` | Slow Productivity (Cal Newport) | `UNRESOLVED` | none | `public/book-covers/slow-productivity.avif`, `public/book-covers/slow-productivity.webp` |
| `smart-brevity` | Smart Brevity (Jim VandeHei, Mike Allen and Roy Schwartz) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `smarter-faster-better` | Smarter Faster Better (Charles Duhigg) | `UNRESOLVED` | none | `public/book-covers/smarter-faster-better.avif`, `public/book-covers/smarter-faster-better.webp` |
| `so-good-they-cant-ignore-you` | So Good They Can't Ignore You: Why Skills Trump Passion in the Quest for Work You Love (Cal Newport) | `UNRESOLVED` | none | `public/book-covers/so-good-they-cant-ignore-you.avif`, `public/book-covers/so-good-they-cant-ignore-you.webp` |
| `sources-of-power` | Sources of Power (Gary Klein) | `UNRESOLVED` | none | `public/book-covers/sources-of-power.avif`, `public/book-covers/sources-of-power.webp` |
| `spark` | Spark (John J. Ratey) | `UNRESOLVED` | none | `public/book-covers/spark.avif`, `public/book-covers/spark.webp` |
| `spin-selling` | SPIN Selling (Neil Rackham) | `UNRESOLVED` | none | `public/book-covers/spin-selling.avif`, `public/book-covers/spin-selling.webp` |
| `start-with-why` | Start With Why (Simon Sinek) | `UNRESOLVED` | none | `public/book-covers/start-with-why.avif`, `public/book-covers/start-with-why.webp` |
| `steal-like-an-artist` | Steal Like an Artist (Austin Kleon) | `UNRESOLVED` | none | `public/book-covers/steal-like-an-artist.avif`, `public/book-covers/steal-like-an-artist.webp` |
| `stillness-is-the-key` | Stillness Is the Key (Ryan Holiday) | `UNRESOLVED` | none | `public/book-covers/stillness-is-the-key.avif`, `public/book-covers/stillness-is-the-key.webp` |
| `stolen-focus` | Stolen Focus (Johann Hari) | `UNRESOLVED` | none | `public/book-covers/stolen-focus.avif`, `public/book-covers/stolen-focus.webp` |
| `stumbling-on-happiness` | Stumbling on Happiness (Daniel Gilbert) | `UNRESOLVED` | none | `public/book-covers/stumbling-on-happiness.avif`, `public/book-covers/stumbling-on-happiness.webp` |
| `super-thinking` | Super Thinking (Gabriel Weinberg; Lauren McCann) | `UNRESOLVED` | none | `public/book-covers/super-thinking.avif`, `public/book-covers/super-thinking.webp` |
| `supercommunicators` | Supercommunicators (Charles Duhigg) | `UNRESOLVED` | none | `public/book-covers/supercommunicators.avif`, `public/book-covers/supercommunicators.webp` |
| `superforecasting` | Superforecasting (Philip E. Tetlock) | `UNRESOLVED` | none | `public/book-covers/superforecasting.avif`, `public/book-covers/superforecasting.webp` |
| `talk-like-ted` | Talk Like TED: The 9 Public-Speaking Secrets of the World's Top Minds (Carmine Gallo) | `UNRESOLVED` | none | `public/book-covers/talk-like-ted.avif`, `public/book-covers/talk-like-ted.webp` |
| `talking-to-strangers` | Talking to Strangers (Malcolm Gladwell) | `UNRESOLVED` | none | `public/book-covers/talking-to-strangers.avif`, `public/book-covers/talking-to-strangers.webp` |
| `tao-te-ching` | Tao Te Ching (Lao Tzu) | `UNRESOLVED` | none | `public/book-covers/tao-te-ching.avif`, `public/book-covers/tao-te-ching.webp` |
| `ted-talks` | TED Talks (Chris Anderson) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `thanks-for-the-feedback` | Thanks for the Feedback (Douglas Stone and Sheila Heen) | `UNRESOLVED` | none | `public/book-covers/thanks-for-the-feedback.avif`, `public/book-covers/thanks-for-the-feedback.webp` |
| `the-12-week-year` | The 12 Week Year (Brian Moran and Michael Lennington) | `UNRESOLVED` | none | `public/book-covers/the-12-week-year.avif`, `public/book-covers/the-12-week-year.webp` |
| `the-33-strategies-of-war` | The 33 Strategies of War (Robert Greene) | `UNRESOLVED` | none | `public/book-covers/the-33-strategies-of-war.avif`, `public/book-covers/the-33-strategies-of-war.webp` |
| `the-4-hour-workweek` | The 4-Hour Workweek (Tim Ferriss) | `UNRESOLVED` | none | `public/book-covers/the-4-hour-workweek.avif`, `public/book-covers/the-4-hour-workweek.webp` |
| `the-48-laws-of-power` | The 48 Laws of Power (Robert Greene) | `UNRESOLVED` | none | `public/book-covers/the-48-laws-of-power.avif`, `public/book-covers/the-48-laws-of-power.webp` |
| `the-5-am-club` | The 5 AM Club (Robin Sharma) | `UNRESOLVED` | none | `public/book-covers/the-5-am-club.avif`, `public/book-covers/the-5-am-club.webp` |
| `the-5-love-languages` | The 5 Love Languages (Gary Chapman) | `UNRESOLVED` | none | `public/book-covers/the-5-love-languages.avif`, `public/book-covers/the-5-love-languages.webp` |
| `the-7-habits-of-highly-effective-people` | The 7 Habits of Highly Effective People (Stephen R. Covey) | `UNRESOLVED` | none | `public/book-covers/the-7-habits-of-highly-effective-people.avif`, `public/book-covers/the-7-habits-of-highly-effective-people.webp` |
| `the-almanack-of-naval-ravikant` | The Almanack of Naval Ravikant (Eric Jorgenson) | `UNRESOLVED` | none | `public/book-covers/the-almanack-of-naval-ravikant.avif`, `public/book-covers/the-almanack-of-naval-ravikant.webp` |
| `the-art-of-gathering` | The Art of Gathering (Priya Parker) | `UNRESOLVED` | none | `public/book-covers/the-art-of-gathering.avif`, `public/book-covers/the-art-of-gathering.webp` |
| `the-art-of-loving` | The Art of Loving (Erich Fromm) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `the-art-of-strategy` | The Art of Strategy (Avinash K. Dixit and Barry J. Nalebuff) | `UNRESOLVED` | none | `public/book-covers/the-art-of-strategy.avif`, `public/book-covers/the-art-of-strategy.webp` |
| `the-art-of-thinking-clearly` | The Art of Thinking Clearly (Rolf Dobelli) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `the-art-of-war` | The Art of War (Sunzi) | `UNRESOLVED` | none | `public/book-covers/the-art-of-war.avif`, `public/book-covers/the-art-of-war.webp` |
| `the-black-swan` | The Black Swan (Nassim N. Taleb) | `UNRESOLVED` | none | `public/book-covers/the-black-swan.avif`, `public/book-covers/the-black-swan.webp` |
| `the-body-keeps-the-score` | The Body Keeps the Score (Bessel van der Kolk) | `UNRESOLVED` | none | `public/book-covers/the-body-keeps-the-score.avif`, `public/book-covers/the-body-keeps-the-score.webp` |
| `the-catalyst` | The Catalyst (Jonah Berger) | `UNRESOLVED` | none | `public/book-covers/the-catalyst.avif`, `public/book-covers/the-catalyst.webp` |
| `the-charisma-myth` | The Charisma Myth (Olivia Fox Cabane) | `UNRESOLVED` | none | `public/book-covers/the-charisma-myth.avif`, `public/book-covers/the-charisma-myth.webp` |
| `the-checklist-manifesto` | The Checklist Manifesto: How to Get Things Right (Atul Gawande) | `UNRESOLVED` | none | `public/book-covers/the-checklist-manifesto.avif`, `public/book-covers/the-checklist-manifesto.webp` |
| `the-comfort-crisis` | The Comfort Crisis (Michael Easter) | `UNRESOLVED` | none | `public/book-covers/the-comfort-crisis.avif`, `public/book-covers/the-comfort-crisis.webp` |
| `the-compound-effect` | The Compound Effect (Darren Hardy) | `UNRESOLVED` | none | `public/book-covers/the-compound-effect.avif`, `public/book-covers/the-compound-effect.webp` |
| `the-courage-to-be-disliked` | The Courage to Be Disliked (Ichiro Kishimi, Fumitake Koga) | `UNRESOLVED` | none | `public/book-covers/the-courage-to-be-disliked.avif`, `public/book-covers/the-courage-to-be-disliked.webp` |
| `the-culture-code` | The Culture Code (Daniel Coyle) | `UNRESOLVED` | none | `public/book-covers/the-culture-code.avif`, `public/book-covers/the-culture-code.webp` |
| `the-demon-haunted-world` | The Demon-Haunted World (Carl Sagan) | `UNRESOLVED` | none | `public/book-covers/the-demon-haunted-world.avif`, `public/book-covers/the-demon-haunted-world.webp` |
| `the-denial-of-death` | The Denial of Death (Ernest Becker) | `UNRESOLVED` | none | `public/book-covers/the-denial-of-death.avif`, `public/book-covers/the-denial-of-death.webp` |
| `the-e-myth-revisited` | The E-Myth Revisited (Michael E. Gerber) | `UNRESOLVED` | none | `public/book-covers/the-e-myth-revisited.avif`, `public/book-covers/the-e-myth-revisited.webp` |
| `the-effective-executive` | The Effective Executive (Peter F. Drucker) | `UNRESOLVED` | none | `public/book-covers/the-effective-executive.avif`, `public/book-covers/the-effective-executive.webp` |
| `the-elephant-in-the-brain` | The Elephant in the Brain (Kevin Simler; Robin Hanson) | `UNRESOLVED` | none | `public/book-covers/the-elephant-in-the-brain.avif`, `public/book-covers/the-elephant-in-the-brain.webp` |
| `the-fine-art-of-small-talk` | The Fine Art of Small Talk (Debra Fine) | `UNRESOLVED` | none | `public/book-covers/the-fine-art-of-small-talk.avif`, `public/book-covers/the-fine-art-of-small-talk.webp` |
| `the-first-20-hours` | The First 20 Hours: How to Learn Anything... Fast! (Josh Kaufman) | `UNRESOLVED` | none | `public/book-covers/the-first-20-hours.avif`, `public/book-covers/the-first-20-hours.webp` |
| `the-first-90-days` | The First 90 Days: Proven Strategies for Getting Up to Speed Faster and Smarter, Updated and Expanded (Michael D. Watkins) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `the-five-dysfunctions-of-a-team` | The Five Dysfunctions of a Team (Patrick Lencioni) | `UNRESOLVED` | none | `public/book-covers/the-five-dysfunctions-of-a-team.avif`, `public/book-covers/the-five-dysfunctions-of-a-team.webp` |
| `the-four-agreements` | The Four Agreements (Don Miguel Ruiz) | `UNRESOLVED` | none | `public/book-covers/the-four-agreements.avif`, `public/book-covers/the-four-agreements.webp` |
| `the-gift-of-fear` | The Gift of Fear (Gavin de Becker) | `UNRESOLVED` | none | `public/book-covers/the-gift-of-fear.avif`, `public/book-covers/the-gift-of-fear.webp` |
| `the-gifts-of-imperfection` | The Gifts of Imperfection (Brené Brown) | `UNRESOLVED` | none | `public/book-covers/the-gifts-of-imperfection.avif`, `public/book-covers/the-gifts-of-imperfection.webp` |
| `the-great-mental-models-vol-1` | The Great Mental Models, Volume 1: General Thinking Concepts (Shane Parrish) | `UNRESOLVED` | none | `public/book-covers/the-great-mental-models-v-1.avif`, `public/book-covers/the-great-mental-models-v-1.webp` |
| `the-great-mental-models-vol-2` | The Great Mental Models, Volume 2: Physics, Chemistry, and Biology (Shane Parrish) | `UNRESOLVED` | none | `public/book-covers/the-great-mental-models-vol-2.avif`, `public/book-covers/the-great-mental-models-vol-2.webp` |
| `the-happiness-hypothesis` | The Happiness Hypothesis (Jonathan Haidt) | `UNRESOLVED` | none | `public/book-covers/the-happiness-hypothesis.avif`, `public/book-covers/the-happiness-hypothesis.webp` |
| `the-happiness-trap` | The Happiness Trap (Russ Harris) | `UNRESOLVED` | none | `public/book-covers/the-happiness-trap.avif`, `public/book-covers/the-happiness-trap.webp` |
| `the-hard-thing-about-hard-things` | The Hard Thing About Hard Things (Ben Horowitz) | `UNRESOLVED` | none | `public/book-covers/the-hard-thing-about-hard-things.avif`, `public/book-covers/the-hard-thing-about-hard-things.webp` |
| `the-innovators-dilemma` | The Innovator's Dilemma: When New Technologies Cause Great Firms to Fail (Clayton M. Christensen) | `UNRESOLVED` | none | `public/book-covers/the-innovators-dilemma.avif`, `public/book-covers/the-innovators-dilemma.webp` |
| `the-intelligent-investor` | The Intelligent Investor (Benjamin Graham) | `UNRESOLVED` | none | `public/book-covers/the-intelligent-investor.avif`, `public/book-covers/the-intelligent-investor.webp` |
| `the-laws-of-human-nature` | The Laws of Human Nature (Robert Greene) | `UNRESOLVED` | none | `public/book-covers/laws-of-human-nature.avif`, `public/book-covers/laws-of-human-nature.webp`, `public/book-covers/the-laws-of-human-nature.avif`, `public/book-covers/the-laws-of-human-nature.webp` |
| `the-lean-startup` | The Lean Startup (Eric Ries) | `UNRESOLVED` | none | `public/book-covers/the-lean-startup.avif`, `public/book-covers/the-lean-startup.webp` |
| `the-let-them-theory` | The Let Them Theory (Mel Robbins) | `UNRESOLVED` | none | `public/book-covers/the-let-them-theory.avif`, `public/book-covers/the-let-them-theory.webp` |
| `the-like-switch` | The Like Switch (Jack Schafer, Marvin Karlins) | `UNRESOLVED` | none | `public/book-covers/the-like-switch.avif`, `public/book-covers/the-like-switch.webp` |
| `the-making-of-a-manager` | The Making of a Manager (Julie Zhuo) | `UNRESOLVED` | none | `public/book-covers/the-making-of-a-manager.avif`, `public/book-covers/the-making-of-a-manager.webp` |
| `the-millionaire-next-door` | The Millionaire Next Door (Thomas J. Stanley and William D. Danko) | `UNRESOLVED` | none | `public/book-covers/the-millionaire-next-door.avif`, `public/book-covers/the-millionaire-next-door.webp` |
| `the-molecule-of-more` | The Molecule of More: How a Single Chemical in Your Brain Drives Love, Sex, and Creativity-and Will Determine the Fate of the Human Race (Daniel Z. Lieberman and Michael E. Long) | `UNRESOLVED` | none | `public/book-covers/the-molecule-of-more.avif`, `public/book-covers/the-molecule-of-more.webp` |
| `the-mom-test` | The Mom Test (Rob Fitzpatrick) | `UNRESOLVED` | none | `public/book-covers/the-mom-test.avif`, `public/book-covers/the-mom-test.webp` |
| `the-mountain-is-you` | The Mountain Is You (Brianna Wiest) | `UNRESOLVED` | none | `public/book-covers/the-mountain-is-you.avif`, `public/book-covers/the-mountain-is-you.webp` |
| `the-next-conversation` | The Next Conversation (Jefferson Fisher) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `the-now-habit` | The Now Habit: A Strategic Program for Overcoming Procrastination and Enjoying Guilt-Free Play (Neil A. Fiore) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `the-obstacle-is-the-way` | The Obstacle Is the Way (Ryan Holiday) | `UNRESOLVED` | none | `public/book-covers/the-obstacle-is-the-way.avif`, `public/book-covers/the-obstacle-is-the-way.webp` |
| `the-one-thing` | The One Thing (Gary Keller, Jay Papasan) | `UNRESOLVED` | none | `public/book-covers/the-one-thing.avif`, `public/book-covers/the-one-thing.webp` |
| `the-organized-mind` | The Organized Mind: Thinking Straight in the Age of Information Overload (Daniel J. Levitin) | `UNRESOLVED` | none | `public/book-covers/the-organized-mind.avif`, `public/book-covers/the-organized-mind.webp` |
| `the-outsiders` | The Outsiders: Eight Unconventional CEOs and Their Radically Rational Blueprint for Success (William N. Thorndike Jr.) | `UNRESOLVED` | none | `public/book-covers/the-outsiders.avif`, `public/book-covers/the-outsiders.webp` |
| `the-paradox-of-choice` | The Paradox of Choice (Barry Schwartz) | `UNRESOLVED` | none | `public/book-covers/the-paradox-of-choice.avif`, `public/book-covers/the-paradox-of-choice.webp` |
| `the-power-of-full-engagement` | The Power of Full Engagement (Jim Loehr and Tony Schwartz) | `UNRESOLVED` | none | `public/book-covers/the-power-of-full-engagement.avif`, `public/book-covers/the-power-of-full-engagement.webp` |
| `the-power-of-habit` | The Power of Habit (Charles Duhigg) | `UNRESOLVED` | none | `public/book-covers/the-power-of-habit.avif`, `public/book-covers/the-power-of-habit.webp` |
| `the-power-of-moments` | The Power of Moments (Chip Heath and Dan Heath) | `UNRESOLVED` | none | `public/book-covers/the-power-of-moments.avif`, `public/book-covers/the-power-of-moments.webp` |
| `the-power-of-now` | The Power of Now (Eckhart Tolle) | `UNRESOLVED` | none | `public/book-covers/the-power-of-now.avif`, `public/book-covers/the-power-of-now.webp` |
| `the-practice` | The Practice (Seth Godin) | `UNRESOLVED` | none | `public/book-covers/the-practice.avif`, `public/book-covers/the-practice.webp` |
| `the-prince` | The Prince (Niccolo Machiavelli) | `UNRESOLVED` | none | `public/book-covers/the-prince.avif`, `public/book-covers/the-prince.webp` |
| `the-procrastination-equation` | The Procrastination Equation (Piers Steel) | `UNRESOLVED` | none | `public/book-covers/the-procrastination-equation.avif`, `public/book-covers/the-procrastination-equation.webp` |
| `the-psychology-of-money` | The Psychology of Money (Morgan Housel) | `UNRESOLVED` | none | `public/book-covers/the-psychology-of-money.avif`, `public/book-covers/the-psychology-of-money.webp` |
| `the-pyramid-principle` | The Pyramid Principle (Barbara Minto) | `UNRESOLVED` | none | `public/book-covers/the-pyramid-principle.avif`, `public/book-covers/the-pyramid-principle.webp` |
| `the-richest-man-in-babylon` | The Richest Man in Babylon (George S. Clason) | `UNRESOLVED` | none | `public/book-covers/the-richest-man-in-babylon.avif`, `public/book-covers/the-richest-man-in-babylon.webp` |
| `the-righteous-mind` | The Righteous Mind (Jonathan Haidt) | `UNRESOLVED` | none | `public/book-covers/the-righteous-mind.avif`, `public/book-covers/the-righteous-mind.webp` |
| `the-road-less-traveled` | The Road Less Traveled (M. Scott Peck) | `UNRESOLVED` | none | `public/book-covers/the-road-less-traveled.avif`, `public/book-covers/the-road-less-traveled.webp` |
| `the-scout-mindset` | The Scout Mindset (Julia Galef) | `UNRESOLVED` | none | `public/book-covers/the-scout-mindset.avif`, `public/book-covers/the-scout-mindset.webp` |
| `the-seven-principles-for-making-marriage-work` | The Seven Principles for Making Marriage Work (John Gottman and Nan Silver) | `UNRESOLVED` | none | `public/book-covers/the-seven-principles-for-making-marriage-work.avif`, `public/book-covers/the-seven-principles-for-making-marriage-work.webp` |
| `the-signal-and-the-noise` | The Signal and the Noise (Nate Silver) | `UNRESOLVED` | none | `public/book-covers/the-signal-and-the-noise.avif`, `public/book-covers/the-signal-and-the-noise.webp` |
| `the-simple-path-to-wealth` | The Simple Path to Wealth (JL Collins) | `UNRESOLVED` | none | `public/book-covers/the-simple-path-to-wealth.avif`, `public/book-covers/the-simple-path-to-wealth.webp` |
| `the-slight-edge` | The Slight Edge: Turning Simple Disciplines into Massive Success and Happiness (Jeff Olson with John David Mann) | `UNRESOLVED` | none | `public/book-covers/the-slight-edge.avif`, `public/book-covers/the-slight-edge.webp` |
| `the-subtle-art-of-not-giving-a-fck` | The Subtle Art of Not Giving a F\*ck (Mark Manson) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `the-tipping-point` | The Tipping Point (Malcolm Gladwell) | `UNRESOLVED` | none | `public/book-covers/the-tipping-point.avif`, `public/book-covers/the-tipping-point.webp` |
| `the-undoing-project` | The Undoing Project (Michael Lewis) | `UNRESOLVED` | none | `public/book-covers/the-undoing-project.avif`, `public/book-covers/the-undoing-project.webp` |
| `the-upside-of-stress` | The Upside of Stress (Kelly McGonigal) | `UNRESOLVED` | none | `public/book-covers/the-upside-of-stress.avif`, `public/book-covers/the-upside-of-stress.webp` |
| `the-war-of-art` | The War of Art (Steven Pressfield) | `UNRESOLVED` | none | `public/book-covers/the-war-of-art.avif`, `public/book-covers/the-war-of-art.webp` |
| `the-whole-brain-child` | The Whole-Brain Child (Daniel J. Siegel and Tina Payne Bryson) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `the-willpower-instinct` | The Willpower Instinct (Kelly McGonigal) | `UNRESOLVED` | none | `public/book-covers/the-willpower-instinct.avif`, `public/book-covers/the-willpower-instinct.webp` |
| `the-year-of-less` | The Year of Less (Cait Flanders) | `UNRESOLVED` | none | `public/book-covers/the-year-of-less.avif`, `public/book-covers/the-year-of-less.webp` |
| `think-again` | Think Again (Adam Grant) | `UNRESOLVED` | none | `public/book-covers/think-again.avif`, `public/book-covers/think-again.webp` |
| `think-and-grow-rich` | Think and Grow Rich (Napoleon Hill) | `UNRESOLVED` | none | `public/book-covers/think-and-grow-rich.avif`, `public/book-covers/think-and-grow-rich.webp` |
| `thinking-fast-and-slow` | Thinking, Fast and Slow (Daniel Kahneman) | `UNRESOLVED` | none | `public/book-covers/thinking-fast-and-slow.avif`, `public/book-covers/thinking-fast-and-slow.webp` |
| `thinking-in-bets` | Thinking in Bets (Annie Duke) | `UNRESOLVED` | none | `public/book-covers/thinking-in-bets.avif`, `public/book-covers/thinking-in-bets.webp` |
| `thinking-in-systems` | Thinking in Systems (Donella H. Meadows) | `UNRESOLVED` | none | `public/book-covers/thinking-in-systems.avif`, `public/book-covers/thinking-in-systems.webp` |
| `this-is-marketing` | This Is Marketing (Seth Godin) | `UNRESOLVED` | none | `public/book-covers/this-is-marketing.avif`, `public/book-covers/this-is-marketing.webp` |
| `tiny-habits` | Tiny Habits (BJ Fogg) | `UNRESOLVED` | none | `public/book-covers/tiny-habits.avif`, `public/book-covers/tiny-habits.webp` |
| `turn-the-ship-around` | Turn the Ship Around! (L. David Marquet) | `UNRESOLVED` | none | `public/book-covers/turn-the-ship-around.avif`, `public/book-covers/turn-the-ship-around.webp` |
| `ultralearning` | Ultralearning: Master Hard Skills, Outsmart the Competition, and Accelerate Your Career (Scott H. Young) | `UNRESOLVED` | none | `public/book-covers/ultralearning.avif`, `public/book-covers/ultralearning.webp` |
| `unreasonable-hospitality` | Unreasonable Hospitality (Will Guidara) | `UNRESOLVED` | none | `public/book-covers/unreasonable-hospitality.avif`, `public/book-covers/unreasonable-hospitality.webp` |
| `verbal-judo` | Verbal Judo (George J. Thompson and Jerry B. Jenkins) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `what-every-body-is-saying` | What Every BODY is Saying (Joe Navarro) | `UNRESOLVED` | none | `public/book-covers/what-every-body-is-saying.avif`, `public/book-covers/what-every-body-is-saying.webp` |
| `when` | When (Daniel H. Pink) | `UNRESOLVED` | none | `public/book-covers/when.avif`, `public/book-covers/when.webp` |
| `why-has-nobody-told-me-this-before` | Why Has Nobody Told Me This Before? (Julie Smith) | `UNRESOLVED` | none | `public/book-covers/why-has-nobody-told-me-this-before.avif`, `public/book-covers/why-has-nobody-told-me-this-before.webp` |
| `why-we-sleep` | Why We Sleep (Matthew Walker) | `UNRESOLVED` | none | `public/book-covers/why-we-sleep.avif`, `public/book-covers/why-we-sleep.webp` |
| `why-zebras-dont-get-ulcers` | Why Zebras Don't Get Ulcers (Robert M. Sapolsky) | `UNRESOLVED` | none | `public/book-covers/why-zebras-dont-get-ulcers.avif`, `public/book-covers/why-zebras-dont-get-ulcers.webp` |
| `willpower` | Willpower: Rediscovering the Greatest Human Strength (Roy F. Baumeister and John Tierney) | `UNRESOLVED` | none | `public/book-covers/willpower.avif`, `public/book-covers/willpower.webp` |
| `wired-for-love` | Wired for Love (Stan Tatkin) | `UNRESOLVED` | none | no repo cover file (none of the cover candidates exists) |
| `you-cant-hurt-me` | Can't Hurt Me: Master Your Mind and Defy the Odds (David Goggins) | `UNRESOLVED` | none | `public/book-covers/you-can't-hurt-me.avif`, `public/book-covers/you-can't-hurt-me.webp` |
| `your-money-or-your-life` | Your Money or Your Life (Vicki Robin and Joe Dominguez) | `UNRESOLVED` | none | `public/book-covers/your-money-or-your-life.avif`, `public/book-covers/your-money-or-your-life.webp` |
| `youre-not-listening` | You're Not Listening (Kate Murphy) | `UNRESOLVED` | none | `public/book-covers/youre-not-listening.avif`, `public/book-covers/youre-not-listening.webp` |
| `zero-to-one` | Zero to One (Peter Thiel) | `UNRESOLVED` | none | `public/book-covers/zero-to-one.avif`, `public/book-covers/zero-to-one.webp` |
