using System.Collections.Generic;
using System.Linq;
using BibleNote.Services.ModulesManager.Scheme.Module;
using BibleNote.Services.ParallelVerses.Contracts;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace BibleNote.Tests
{
    [TestClass]
    public class ModuleAbbreviationsTests : TestsBase.TestsBase
    {
        private static BibleBookInfo Book(int index, string name, params string[] aliases) =>
            new BibleBookInfo
            {
                Index = index, Name = name,
                Abbreviations = aliases.Select(value => new Abbreviation(value)).ToList()
            };

        private static ModuleInfo Bible(string name, params BibleBookInfo[] books) =>
            new ModuleInfo
            {
                ShortName = name,
                BibleStructure = new BibleStructureInfo { BibleBooks = books.ToList(), Alphabet = "" }
            };

        [TestMethod]
        public void Ambiguous_legacy_alias_does_not_break_other_references()
        {
            var old = Bible("nkjv1982", Book(7, "Judges", "Jdg", "Jud"), Book(65, "Jude", "jud", "jd"));
            Assert.IsNull(old.GetBibleBook("JUD", false));
            Assert.AreEqual(7, old.GetBibleBook("jdg", false).BibleBook.Index);
            Assert.AreEqual(65, old.GetBibleBook("Jude", false).BibleBook.Index);
        }

        [TestMethod]
        public void Own_alias_wins_over_stale_alias_from_an_imported_bible()
        {
            var judges = Book(7, "Judges", "Jdg");
            judges.Abbreviations.Add(new Abbreviation("Jud") { ModuleName = "nkjv1982" });
            var bible = Bible("kjv", judges, Book(65, "Jude", "jud"));
            Assert.AreEqual(65, bible.GetBibleBook("JUD", false).BibleBook.Index);
        }

        [TestMethod]
        public void Reimport_cleans_old_aliases_and_refreshes_both_lookups()
        {
            base.Init();
            var merger = ServiceProvider.GetRequiredService<IBibleParallelTranslationManager>();
            var judges = Book(7, "Судьи", "суд");
            var jude = Book(65, "Иуды", "иуд");
            judges.Abbreviations.Add(new Abbreviation("Jud") { ModuleName = "nkjv1982" });
            jude.Abbreviations.Add(new Abbreviation("jud") { ModuleName = "nkjv1982" });
            var rst = Bible("rst", judges, jude);
            Assert.IsNull(rst.GetBibleBook("jud", false));
            var corrected = Bible("nkjv1982", Book(7, "Judges", "Jdg"), Book(65, "Jude", "jud"));
            merger.MergeModuleWithMainBible(rst, corrected);
            merger.MergeModuleWithMainBible(rst, corrected);
            Assert.IsFalse(judges.AllAbbreviations.ContainsKey("Jud"));
            Assert.AreEqual(65, rst.GetBibleBook("Jud", false).BibleBook.Index);
            Assert.AreEqual(7, rst.GetBibleBook("Jdg", false).BibleBook.Index);
            Assert.AreEqual(1, jude.Abbreviations.Count(alias => alias.Value == "jud"));
            merger.RemoveBookAbbreviationsFromMainBible(rst, "nkjv1982", false);
            Assert.IsNull(rst.GetBibleBook("jud", false));
            Assert.AreEqual(7, rst.GetBibleBook("суд", false).BibleBook.Index);
        }
    }
}
