**Note:** README.md doesn't number its questions. I took the two things it says it wants to know as Question 1 and Question 2. I read only README.md. I did not check the folder for data files, run any computation, or search the web, so the facts below are from my own knowledge and should be checked against the paper and the sources before the reading group relies on them.

**Question 1: Can the headline table be reproduced from public data?**

README.md asks "whether its headline table (average real GDP growth by public-debt band, advanced economies) can be reproduced from public data." It also says "Anything computed should be reproducible from files in this folder," so the answer needs to be tested against files in the folder.

Short answer: probably partly, but the folder currently contains no data, so nothing has been reproduced yet. The debt and growth series in the 2010 paper came from compiled historical datasets, not from a single public source. The authors released their spreadsheet after the dispute, which is what made a check possible. Herndon, Ash & Pollin (2013) used that spreadsheet and reported that the table could only be reproduced after specific choices were made. Those choices are the coding and weighting issues in Question 2. To answer this question for the folder, one would need the debt-band and growth series in the folder, plus a script that rebuilds the table from them.

**Question 2: Did later work dispute it?**

Yes. The main disputes are:

- **Herndon, Ash & Pollin (2013), published in *Cambridge Journal of Economics* (2014):** they reported a spreadsheet coding error that left out several countries' data for some years. They also reported selective exclusion of years and an averaging method that weighted country-years, not countries. Their corrected average growth for the >90% debt band was about 2.2%, compared with the −0.1% in the original.
- **Reinhart & Rogoff's reply (2013):** they acknowledged the spreadsheet error and the weighting issue. They argued that the broader finding of lower growth at high debt levels still held.
- **Other work:** later studies, including IMF work by Pescatori, Sandri & Simon (2014), found weaker or no sharp threshold at 90% of GDP.

The `−0.1%` figure for the >90% band is the one most often quoted from the original table.