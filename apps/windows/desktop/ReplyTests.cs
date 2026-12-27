using System;
class ReplyTests {
    static void Main() {
        string valid = "{\"ready\":true,\"pid\":43,\"port\":8172,\"url\":\"http://127.0.0.1:8172/launch#" + new string('A', 43) + "\"}";
        if (Reply.Parse(valid).AbsolutePath != "/launch") throw new Exception("Path lost");
        foreach (string input in new [] { "log", "{}", valid.Replace("true", "false"),
            valid.Replace(":8172/", ":8173/"), valid.Replace("127.0.0.1", "example.org"),
            valid.Replace("/launch", "/tinker/"), valid.Replace("#A", "?A"), valid.Replace("#A", "#"),
            valid.Replace("http:", "file:"), valid.Replace("//", "//user@") })
            if (Reply.Parse(input) != null) throw new Exception("Unexpected launch");
        Console.WriteLine("Reply checks passed");
    }
}
