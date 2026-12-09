using System;
using System.Collections.Generic;
using System.Net;
using System.Text;
using System.Linq;
using System.Text.RegularExpressions;
using BibleNote.Services.ModulesManager.Scheme.ZefaniaXml;

namespace BibleNote.Application.Controllers
{
    public static class VerseRichTextProjector
    {
        public static VerseRichTextResponse Project(VERS verse, int bookIndex = 0)
        {
            if (verse?.Items == null)
                return null;

            var result = new VerseRichTextResponse
            {
                Text = string.Empty,
                Decorations = new List<VerseTextDecorationResponse>(),
                Breaks = new List<VerseTextBreakResponse>(),
                Footnotes = new List<VerseFootnoteResponse>(),
                StrongNumbers = new List<VerseStrongNumberResponse>()
            };
            var text = new StringBuilder();
            AppendItems(verse.Items, text, result, bookIndex);
            result.Text = text.ToString();
            if (result.Decorations.Count == 0 && result.Breaks.Count == 0 && result.Footnotes.Count == 0 && result.StrongNumbers.Count == 0)
                return null;
            return result;
        }

        private static void AppendItems(object[] items, StringBuilder text, VerseRichTextResponse result, int bookIndex)
        {
            if (items == null)
                return;

            foreach (var item in items)
            {
                if (item is string value)
                {
                    text.Append(WebUtility.HtmlDecode(WebUtility.HtmlDecode(value)).Replace("|", string.Empty));
                }
                else if (item is STYLE style)
                {
                    var start = text.Length;
                    AppendItems(style.Items, text, result, bookIndex);
                    AddDecoration(result, start, text.Length, StyleKind(style));
                }
                else if (item is SUP superscript)
                {
                    var start = text.Length;
                    AppendItems(superscript.Items, text, result, bookIndex);
                    AddDecoration(result, start, text.Length, superscript.art == SupType.xsub ? "subscript" : "superscript");
                }
                else if (item is GRAM grammar)
                {
                    var start = text.Length;
                    AppendItems(grammar.Items, text, result, bookIndex);
                    var end = text.Length;
                    if (end == start)
                    {
                        // A MyBible anchor follows its word, possibly after punctuation
                        // or another anchor for the same word.
                        var word = Regex.Match(text.ToString(), @"[\p{L}\p{M}\p{N}]+(?:['’\-][\p{L}\p{M}\p{N}]+)*[^\p{L}\p{M}\p{N}]*$");
                        if (word.Success)
                        {
                            start = word.Index;
                            end = word.Index + word.Value.TrimEnd().Length;
                            while (end > start && !char.IsLetterOrDigit(text[end - 1]) && char.GetUnicodeCategory(text[end - 1]) != System.Globalization.UnicodeCategory.NonSpacingMark) end--;
                        }
                    }
                    var numbers = Regex.Split(grammar.str ?? string.Empty, @"[\s,;]+")
                        .Select(number => NormalizeStrongNumber(number, bookIndex))
                        .Where(number => number != null).Distinct().ToList();
                    if (end > start && numbers.Count > 0)
                    {
                        var existing = result.StrongNumbers.FirstOrDefault(item => item.StartOffset == start && item.EndOffset == end);
                        if (existing != null) existing.Numbers = existing.Numbers.Concat(numbers).Distinct().ToList();
                        else result.StrongNumbers.Add(new VerseStrongNumberResponse { StartOffset = start, EndOffset = end, Numbers = numbers });
                    }
                }
                else if (item is BR lineBreak)
                {
                    result.Breaks.Add(new VerseTextBreakResponse
                    {
                        Offset = text.Length,
                        Kind = lineBreak.art == BreakType.xp ? "paragraph" : "line"
                    });
                }
                else if (item is NOTE note)
                {
                    var noteText = string.Concat(note.Text ?? new string[0]);
                    if (note.Items != null)
                        noteText += VERS.GetVerseText(note.Items) ?? string.Empty;
                    result.Footnotes.Add(new VerseFootnoteResponse
                    {
                        Offset = text.Length,
                        Marker = WebUtility.HtmlDecode(note.ex ?? string.Empty),
                        Text = WebUtility.HtmlDecode(noteText).Trim()
                    });
                }
            }
        }

        private static string NormalizeStrongNumber(string value, int bookIndex)
        {
            var match = Regex.Match(value, @"^([HGhg]?)(0*[1-9]\d*)$");
            if (!match.Success || !int.TryParse(match.Groups[2].Value, out var number)) return null;
            var prefix = match.Groups[1].Value.ToUpperInvariant();
            if (prefix.Length == 0)
            {
                if (bookIndex <= 0) return null;
                prefix = bookIndex <= 39 ? "H" : "G";
            }
            return prefix + number;
        }

        private static string StyleKind(STYLE style)
        {
            if (string.Equals(style.id, "mybible-words-of-jesus", StringComparison.OrdinalIgnoreCase))
                return "words-of-jesus";
            if (string.Equals(style.id, "mybible-translator-added", StringComparison.OrdinalIgnoreCase))
                return "translator-added";
            if (string.Equals(style.id, "mybible-special-text", StringComparison.OrdinalIgnoreCase))
                return "special-text";
            return style.fsSpecified ? style.fs.ToString().ToLowerInvariant() : "styled";
        }

        private static void AddDecoration(VerseRichTextResponse result, int start, int end, string kind)
        {
            if (end <= start)
                return;
            result.Decorations.Add(new VerseTextDecorationResponse
            {
                StartOffset = start,
                EndOffset = end,
                Kind = kind
            });
        }
    }
}
