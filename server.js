const path = require("path");

app.use(express.static(__dirname));
app.use(express.static(path.join(__dirname, "public")));

app.get("/agent.html", (req, res) => {
  res.sendFile(path.join(__dirname, "agent.html"));
});
